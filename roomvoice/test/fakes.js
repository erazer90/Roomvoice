// Simulierte Lautsprecher für den End-to-End-Test. Sie holen den Stream wie echte Geräte per HTTP ab.
import http from 'node:http';
import tls from 'node:tls';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { encodeMessage, FrameReader, NS } from '../src/cast/protocol.js';
import { xmlEscape, xmlUnescape } from '../src/sonos/soap.js';

async function slurp(url, sink) {
  try {
    await slurpInner(url, sink);
  } catch (err) {
    sink.error = err;
    sink.done = true;
  }
}

async function slurpInner(url, sink) {
  const res = await fetch(url);
  sink.headers = Object.fromEntries(res.headers);
  sink.status = res.status;
  const chunks = [];
  for await (const c of res.body) chunks.push(Buffer.from(c));
  sink.bytes = Buffer.concat(chunks);
  sink.done = true;
}

export function fakeSonos() {
  const state = { uri: 'x-rincon-queue:RINCON_FAKE#0', meta: '', transport: 'PLAYING', track: 3, relTime: '0:01:23', volume: 22, mute: '0' };
  const calls = [];
  const stream = {};
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      const action = req.headers.soapaction.replace(/"/g, '').split('#')[1];
      const inner = body.match(new RegExp(`<u:${action}[^>]*>([\\s\\S]*)</u:${action}>`))[1];
      const args = Object.fromEntries([...inner.matchAll(/<(\w+)>([\s\S]*?)<\/\1>/g)].map((m) => [m[1], xmlUnescape(m[2])]));
      calls.push({ action, args });
      let out = {};
      switch (action) {
        case 'GetMediaInfo': out = { CurrentURI: state.uri, CurrentURIMetaData: state.meta }; break;
        case 'GetTransportInfo': out = { CurrentTransportState: state.transport }; break;
        case 'GetPositionInfo': out = { Track: state.track, RelTime: state.relTime }; break;
        case 'GetVolume': out = { CurrentVolume: state.volume }; break;
        case 'GetMute': out = { CurrentMute: state.mute }; break;
        case 'SetVolume': state.volume = Number(args.DesiredVolume); break;
        case 'SetMute': state.mute = String(args.DesiredMute); break;
        case 'SetAVTransportURI': state.uri = args.CurrentURI; state.meta = args.CurrentURIMetaData; break;
        case 'Play':
          state.transport = 'PLAYING';
          if (state.uri.startsWith('x-rincon-mp3radio://')) slurp(state.uri.replace('x-rincon-mp3radio://', 'http://'), stream);
          break;
        case 'Stop': state.transport = 'STOPPED'; break;
      }
      const xml = Object.entries(out).map(([k, v]) => `<${k}>${xmlEscape(v)}</${k}>`).join('');
      res.writeHead(200, { 'Content-Type': 'text/xml' });
      res.end(`<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><u:${action}Response xmlns:u="x">${xml}</u:${action}Response></s:Body></s:Envelope>`);
    });
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ server, port: server.address().port, calls, state, stream })));
}

export function fakeCast() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rv-cast-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', 'k.pem', '-out', 'c.pem', '-days', '1', '-subj', '/CN=fake-cast'], { cwd: dir, stdio: 'ignore' });
  const state = { level: 0.3, muted: false, app: { appId: 'SPOTIFY', displayName: 'Spotify', sessionId: 'old', isIdleScreen: false } };
  const calls = [];
  const stream = {};
  const status = () => ({ volume: { level: state.level, muted: state.muted }, applications: state.app ? [state.app] : [] });
  const server = tls.createServer({ key: fs.readFileSync(path.join(dir, 'k.pem')), cert: fs.readFileSync(path.join(dir, 'c.pem')) }, (sock) => {
    const reply = (m, payload) => sock.write(encodeMessage({ sourceId: m.destinationId, destinationId: m.sourceId, namespace: m.namespace, payload }));
    const reader = new FrameReader((m) => {
      const d = m.data;
      calls.push({ ns: m.namespace, dest: m.destinationId, type: d.type, data: d });
      if (d.type === 'PING') return reply(m, { type: 'PONG' });
      if (m.namespace === NS.receiver) {
        if (d.type === 'SET_VOLUME') {
          if (d.volume.level !== undefined) state.level = d.volume.level;
          if (d.volume.muted !== undefined) state.muted = d.volume.muted;
        }
        if (d.type === 'LAUNCH') state.app = { appId: d.appId, displayName: 'Default Media Receiver', sessionId: 'sess-1', transportId: 'transport-1', isIdleScreen: false };
        if (d.type === 'STOP') state.app = null;
        return reply(m, { type: 'RECEIVER_STATUS', requestId: d.requestId, status: status() });
      }
      if (m.namespace === NS.media && d.type === 'LOAD') {
        slurp(d.media.contentId, stream);
        return reply(m, { type: 'MEDIA_STATUS', requestId: d.requestId, status: [{ playerState: 'BUFFERING' }] });
      }
    });
    sock.on('data', (c) => reader.push(c));
    sock.on('error', () => {});
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ server, port: server.address().port, calls, state, stream })));
}
