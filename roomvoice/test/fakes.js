// Simulierte Lautsprecher für den End-to-End-Test. Sie holen den Stream wie echte Geräte per HTTP ab.
import http from 'node:http';
import tls from 'node:tls';
import dgram from 'node:dgram';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import OpusScript from 'opusscript';
import { AUDIO_STREAMING_RECEIVER, encodeMessage, FrameReader, NS } from '../src/cast/protocol.js';
import { cryptFrame } from '../src/cast/streaming.js';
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
  try {
    for await (const c of res.body) {
      if (!chunks.length) sink.firstAt = Date.now();
      chunks.push(Buffer.from(c));
    }
  } catch {
    // WAV: angekündigte Länge wird nie erreicht, die Verbindung endet mit der Durchsage.
  }
  sink.bytes = Buffer.concat(chunks);
  sink.done = true;
}

// Empfänger für Cast-Echtzeit: entschlüsselt, dekodiert, bestätigt. dropEvery simuliert WLAN-Verluste.
function fakeReceiver(offer, rtp, { dropEvery }) {
  const s = offer.supportedStreams[0];
  const key = Buffer.from(s.aesKey, 'hex');
  const mask = Buffer.from(s.aesIvMask, 'hex');
  const opus = new OpusScript(48000, 2);
  Object.assign(rtp, { offer: s, frames: new Map(), pcm: [], reports: 0, dropped: 0, checkpoint: -1, max: -1 });
  const dropped = new Set();
  const sock = dgram.createSocket('udp4');
  sock.on('message', (m, from) => {
    if (m[1] === 200) {
      rtp.reports++;
      return;
    }
    let id = m[13];
    while (id < rtp.checkpoint - 100) id += 256;
    if (dropEvery && id % dropEvery === 3 && !dropped.has(id)) {
      dropped.add(id);
      rtp.dropped++;
      return;
    }
    rtp.frames.set(id, { at: Date.now(), ts: m.readUInt32BE(4), data: cryptFrame(key, mask, id, m.subarray(19)) });
    rtp.max = Math.max(rtp.max, id);
    while (rtp.frames.has(rtp.checkpoint + 1)) {
      rtp.checkpoint++;
      rtp.pcm.push(Buffer.from(opus.decode(rtp.frames.get(rtp.checkpoint).data)));
    }
    const lost = [];
    for (let f = rtp.checkpoint + 1; f < rtp.max; f++) if (!rtp.frames.has(f)) lost.push(f);
    const fb = Buffer.alloc(20 + lost.length * 4);
    fb[0] = 0x8f;
    fb[1] = 206;
    fb.writeUInt16BE(fb.length / 4 - 1, 2);
    fb.writeUInt32BE(1, 4);
    fb.writeUInt32BE(s.ssrc, 8);
    fb.write('CAST', 12);
    fb[16] = rtp.checkpoint & 0xff;
    fb[17] = lost.length;
    fb.writeUInt16BE(s.targetDelay, 18);
    lost.forEach((f, i) => {
      fb[20 + i * 4] = f & 0xff;
      fb.writeUInt16BE(0xffff, 21 + i * 4);
    });
    sock.send(Buffer.concat([Buffer.from('80cf000100000001', 'hex'), fb]), from.port, from.address);
  });
  return new Promise((r) => sock.bind(0, '127.0.0.1', () => r(sock)));
}

export function fakeSonos({ wav = true } = {}) {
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
          if (state.uri.startsWith('http://')) {
            if (wav) slurp(state.uri, stream);
            else state.transport = 'TRANSITIONING';
          }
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

export function fakeCast({ realtime = true, dropEvery = 0 } = {}) {
  const rtp = {};
  const socks = [];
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
        if (d.type === 'LAUNCH' && d.appId === AUDIO_STREAMING_RECEIVER && !realtime) return reply(m, { type: 'LAUNCH_ERROR', requestId: d.requestId, reason: 'NOT_FOUND' });
        if (d.type === 'LAUNCH') state.app = { appId: d.appId, displayName: 'Default Media Receiver', sessionId: 'sess-1', transportId: 'transport-1', isIdleScreen: false };
        if (d.type === 'STOP') state.app = null;
        return reply(m, { type: 'RECEIVER_STATUS', requestId: d.requestId, status: status() });
      }
      if (m.namespace === NS.webrtc && d.type === 'OFFER') {
        fakeReceiver(d.offer, rtp, { dropEvery }).then((sock) => {
          socks.push(sock);
          reply(m, { type: 'ANSWER', seqNum: d.seqNum, result: 'ok', answer: { udpPort: sock.address().port, sendIndexes: [0], ssrcs: [1] } });
        });
        return;
      }
      if (m.namespace === NS.media && d.type === 'LOAD') {
        slurp(d.media.contentId, stream);
        return reply(m, { type: 'MEDIA_STATUS', requestId: d.requestId, status: [{ playerState: 'PLAYING' }] });
      }
    });
    sock.on('data', (c) => reader.push(c));
    sock.on('error', () => {});
  });
  server.on('close', () => socks.forEach((x) => x.close()));
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ server, port: server.address().port, calls, state, stream, rtp })));
}
