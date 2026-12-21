import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { timingSafeEqual, createHash } from 'node:crypto';
import { WebSocketServer } from 'ws';
import { config } from './config.js';
import { logger } from './log.js';
import { localIPv4s, localIpFor, normalizeIp, primaryIPv4 } from './net.js';
import { ensureCertificates } from './certs.js';
import { DeviceRegistry } from './devices.js';
import { Announcer } from './announcer.js';
import { WAV_LENGTH } from './audio.js';

const log = logger('server');
const PUBLIC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../public');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json',
  '.json': 'application/json',
};

const sha = (s) => createHash('sha256').update(String(s)).digest();

export async function createApp(cfg = config, deps = {}) {
  const advertiseIp = primaryIPv4(cfg.advertiseIp);
  const streamBase = `http://${advertiseIp}:${cfg.httpPort}`;
  const registry = deps.registry || new DeviceRegistry(cfg);
  const streamBaseFor = async (d) => (cfg.advertiseIp ? streamBase : `http://${await localIpFor(d.host)}:${cfg.httpPort}`);
  const announcer = new Announcer({ registry, streamBaseFor, cfg, makePlayer: deps.makePlayer });
  const uiOverHttp = cfg.httpsPort === 0;
  const direct = cfg.httpsPort > 0;
  const pinOk = (given) => !cfg.accessPin || timingSafeEqual(sha(given || ''), sha(cfg.accessPin));

  // ---------- Lautsprecher-Stream (HTTP) ----------
  function handleStream(req, res) {
    const m = req.url.match(/^\/stream\/([a-f0-9]+)\.(mp3|wav)/);
    const stream = m && announcer.stream(m[1]);
    const format = m?.[2];
    if (!stream?.open(format)) {
      res.writeHead(404, { Connection: 'close' }).end();
      return;
    }
    // Wie ein Internetradio: ohne Chunked-Encoding, Ende = Verbindungsende. Das verträgt Sonos am besten.
    res.useChunkedEncodingByDefault = false;
    res.writeHead(200, {
      ...(format === 'wav' ? { 'Content-Type': 'audio/wav', 'Content-Length': WAV_LENGTH } : { 'Content-Type': 'audio/mpeg', 'icy-name': 'Roomvoice Durchsage', 'icy-br': String(cfg.bitrateKbps) }),
      'Cache-Control': 'no-cache, no-store',
      Connection: 'close',
      'Access-Control-Allow-Origin': '*',
    });
    if (req.method === 'HEAD') return res.end();
    res.socket?.setNoDelay(true);
    const remote = normalizeIp(req.socket.remoteAddress);
    log.info(`Stream ${m[1]} (${format}) abgeholt von ${remote} (${req.headers['user-agent'] || '?'})`);
    if (!stream.attach(res, remote, format)) res.end();
  }

  // ---------- UI + API ----------
  function serveStatic(req, res) {
    let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (p === '/') p = '/index.html';
    const file = path.normalize(path.join(PUBLIC_DIR, p));
    if (!file.startsWith(PUBLIC_DIR + path.sep)) return res.writeHead(403).end();
    fs.readFile(file, (err, data) => {
      if (err) return res.writeHead(404).end('Nicht gefunden');
      res.writeHead(200, {
        'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
        'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(data);
    });
  }

  function json(res, code, body) {
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
  }

  // viaIngress: Home Assistant hat die Anmeldung bereits geprüft, die PIN entfällt.
  async function handleApi(req, res, viaIngress) {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/api/info') {
      return json(res, 200, {
        pinRequired: !!cfg.accessPin && !viaIngress,
        announceVolume: cfg.announceVolume,
        ingress: viaIngress,
        httpPort: cfg.httpPort,
        httpsPort: cfg.httpsPort,
      });
    }
    if (!viaIngress && !pinOk(req.headers['x-pin'])) return json(res, 401, { error: 'PIN falsch' });
    if (url.pathname === '/api/devices') {
      if (url.searchParams.get('refresh') === '1' && !announcer.busy) await registry.refresh();
      return json(res, 200, { devices: registry.list(), lastScan: registry.lastScan, busy: announcer.busy });
    }
    json(res, 404, { error: 'Unbekannt' });
  }

  let caPath = null;
  function handleUi(req, res, viaIngress = false) {
    if (req.url.startsWith('/api/')) return handleApi(req, res, viaIngress).catch((err) => json(res, 500, { error: err.message }));
    if (req.url === '/ca.crt' && caPath) {
      res.writeHead(200, { 'Content-Type': 'application/x-x509-ca-cert', 'Content-Disposition': 'attachment; filename="roomvoice-ca.crt"' });
      return fs.createReadStream(caPath).pipe(res);
    }
    serveStatic(req, res);
  }

  const httpServer = http.createServer((req, res) => {
    if (req.url.startsWith('/stream/')) return handleStream(req, res);
    if (uiOverHttp) return handleUi(req, res);
    if (req.url === '/ca.crt' && caPath) return handleUi(req, res);
    if (!direct) return res.writeHead(404, { Connection: 'close' }).end();
    const host = (req.headers.host || advertiseIp).replace(/:\d+$/, '');
    res.writeHead(302, { Location: `https://${host}:${cfg.httpsPort}${req.url}` }).end();
  });

  let httpsServer = null;
  if (direct) {
    let tlsOpts;
    if (cfg.tlsCert && cfg.tlsKey) {
      tlsOpts = { cert: fs.readFileSync(cfg.tlsCert), key: fs.readFileSync(cfg.tlsKey) };
    } else {
      const c = ensureCertificates({ dataDir: cfg.dataDir, ips: localIPv4s().concat(advertiseIp), hosts: cfg.publicHosts });
      tlsOpts = { cert: c.cert, key: c.key };
      caPath = c.caPath;
    }
    httpsServer = https.createServer(tlsOpts, (req, res) => handleUi(req, res));
  }

  // ---------- Home-Assistant-Ingress ----------
  const fromIngress = (req) => normalizeIp(req.socket.remoteAddress) === cfg.ingressAllow;
  const ingressServer =
    cfg.ingressPort == null
      ? null
      : http.createServer((req, res) => (fromIngress(req) ? handleUi(req, res, true) : res.writeHead(403).end()));

  // ---------- WebSocket: Steuerung + Mikrofon-Audio ----------
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  let nextClient = 1;
  const onUpgrade = (viaIngress) => (req, socket, head) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname !== '/ws') return socket.destroy();
    if (viaIngress ? !fromIngress(req) : !pinOk(url.searchParams.get('pin'))) {
      socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  };
  if (httpsServer) httpsServer.on('upgrade', onUpgrade(false));
  else if (uiOverHttp) httpServer.on('upgrade', onUpgrade(false));
  ingressServer?.on('upgrade', onUpgrade(true));

  const send = (ws, obj) => ws.readyState === 1 && ws.send(JSON.stringify(obj));
  announcer.on('update', (st) => {
    for (const ws of wss.clients) send(ws, { type: 'state', ...st, mine: st.owner === ws.clientId });
  });

  wss.on('connection', (ws, req) => {
    ws.clientId = `c${nextClient++}`;
    log.info(`Client ${ws.clientId} verbunden (${normalizeIp(req.socket.remoteAddress)})`);
    send(ws, { type: 'hello', clientId: ws.clientId });
    const st = announcer.publicState();
    send(ws, { type: 'state', ...st, mine: st.owner === ws.clientId });
    ws.isAlive = true;
    ws.on('pong', () => (ws.isAlive = true));

    ws.on('message', (data, isBinary) => {
      if (isBinary) return announcer.pushMic(ws.clientId, data);
      let msg;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (msg.type === 'start') {
        announcer
          .start({ targetIds: msg.targets || [], volume: msg.volume, owner: ws.clientId })
          .catch((err) => send(ws, { type: 'error', code: err.code, message: err.message }));
      } else if (msg.type === 'stop') {
        announcer.stop(ws.clientId);
      }
    });
    // Verbindungsabbruch = Taste losgelassen.
    ws.on('close', () => announcer.stop(ws.clientId, 'Verbindung zum Handy getrennt'));
  });

  const ping = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.isAlive) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
  }, 10000);
  ping.unref();

  const listenOn = (srv, port) =>
    new Promise((resolve, reject) => {
      srv.once('error', reject);
      srv.listen(port, resolve);
    });

  return {
    registry,
    announcer,
    httpServer,
    httpsServer,
    streamBase,
    async listen() {
      await listenOn(httpServer, cfg.httpPort);
      if (httpsServer) await listenOn(httpsServer, cfg.httpsPort);
      if (ingressServer) {
        await listenOn(ingressServer, cfg.ingressPort);
        log.info('Bedienung über Home Assistant (Seitenleiste) bereit.');
      }
      log.info(`Stream-Basis: ${streamBase}`);
      if (!httpsServer && !uiOverHttp) return null;
      const uiUrl = httpsServer ? `https://${advertiseIp}:${cfg.httpsPort}` : `http://${advertiseIp}:${cfg.httpPort}`;
      log.info(`Bedienung:   ${uiUrl}`);
      if (caPath) log.info(`CA fürs Handy: http://${advertiseIp}:${cfg.httpPort}/ca.crt`);
      if (!cfg.accessPin) log.warn('Keine ACCESS_PIN gesetzt: jeder im Heimnetz kann Durchsagen machen.');
      return uiUrl;
    },
    close() {
      clearInterval(ping);
      for (const ws of wss.clients) ws.terminate();
      httpServer.close();
      httpServer.closeAllConnections();
      httpsServer?.close();
      httpsServer?.closeAllConnections();
      ingressServer?.close();
      ingressServer?.closeAllConnections();
    },
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let app;
  try {
    if (config.isHaApp) {
      const r = await fetch('http://supervisor/addons/self/info', { headers: { Authorization: `Bearer ${process.env.SUPERVISOR_TOKEN}` } });
      if (!r.ok) throw new Error(`Supervisor antwortet mit HTTP ${r.status}`);
      config.ingressPort = (await r.json()).data.ingress_port;
    }
    app = await createApp();
    await app.listen();
  } catch (err) {
    if (err.code === 'EACCES' && err.path) log.error(`Keine Schreibrechte auf ${err.path}. Docker: "sudo chown -R 1000:1000 ./data".`);
    else if (err.code === 'EADDRINUSE') log.error(`Port ${err.port} ist schon belegt. HTTP_PORT/HTTPS_PORT anpassen.`);
    else if (err.code === 'ENOENT' && /openssl/.test(err.message)) log.error('openssl fehlt. Bitte installieren oder TLS_CERT/TLS_KEY setzen.');
    else log.error(err.stack || err.message);
    process.exit(1);
  }
  app.registry.refresh().catch((err) => log.warn(err.message));
  app.registry.autoRefresh(5 * 60 * 1000, () => app.announcer.busy);
  // Beim Beenden eine laufende Durchsage sauber abschließen, damit die Lautsprecher wieder spielen, was vorher lief.
  let stopping = false;
  const shutdown = async () => {
    if (stopping) return process.exit(1);
    stopping = true;
    log.info('Beende…');
    if (app.announcer.busy) {
      app.announcer.stop(null, 'Server wird beendet');
      const deadline = Date.now() + app.announcer.cfg.tailMs + 20000;
      while (app.announcer.busy && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
    }
    app.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
