import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import WebSocket from 'ws';
import { createApp } from '../src/server.js';
import { config } from '../src/config.js';
import { fastPath } from '../src/fastpath.js';
import { fakeCast, fakeSonos } from './fakes.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Anteil der Energie bei Frequenz f in einem Fenster (Goertzel).
function toneShare(pcm, start, len, f, sr = 48000) {
  const k = (2 * Math.cos((2 * Math.PI * f) / sr));
  let s1 = 0, s2 = 0, energy = 0;
  for (let i = start; i < start + len; i++) {
    const x = pcm[i] / 32768;
    energy += x * x;
    const s = x + k * s1 - s2;
    s2 = s1;
    s1 = s;
  }
  const power = s1 * s1 + s2 * s2 - k * s1 * s2;
  return energy > 1e-3 ? (2 * power) / (len * energy) : 0;
}

// Linker Kanal aus Stereo-PCM16.
function left(buf) {
  const out = new Int16Array(Math.floor(buf.length / 4));
  for (let i = 0; i < out.length; i++) out[i] = buf.readInt16LE(i * 4);
  return out;
}

function decodeMp3(buf) {
  const r = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'mp3', '-i', 'pipe:0', '-f', 's16le', '-ac', '1', '-ar', '48000', 'pipe:1'], { input: buf, maxBuffer: 64 * 1024 * 1024 });
  assert.equal(r.status, 0, r.stderr?.toString());
  return new Int16Array(r.stdout.buffer, r.stdout.byteOffset, r.stdout.length / 2);
}

// fast: WAV + Cast-Echtzeit (mit 5 % Paketverlust). Sonst können die Lautsprecher das nicht und es muss per MP3 gehen.
for (const fast of [true, false]) test(`Durchsage end-to-end (${fast ? 'schneller Weg' : 'Rückfall auf MP3'}): Handy -> Server -> Sonos + Cast -> Wiederherstellung`, { timeout: 30000 }, async () => {
  fastPath.reset();
  const sonos = await fakeSonos({ wav: fast });
  const cast = await fakeCast({ realtime: fast, dropEvery: 20 });
  const devices = [
    { id: 'sonos:RINCON_FAKE', kind: 'sonos', name: 'Küche', host: '127.0.0.1', port: sonos.port, coordinator: true },
    { id: 'cast:fake', kind: 'cast', name: 'Wohnzimmer', host: '127.0.0.1', port: cast.port },
  ];
  const registry = { list: () => devices, get: (id) => devices.find((d) => d.id === id), refresh: async () => devices, lastScan: Date.now() };
  const cfg = {
    ...config,
    httpPort: 18080,
    httpsPort: 18443,
    advertiseIp: '127.0.0.1',
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'rv-data-')),
    accessPin: '4711',
    tailMs: 800,
    connectTimeoutMs: 4000,
    fastTimeoutMs: 800,
  };
  const app = await createApp(cfg, { registry });
  await app.listen();

  try {
    // PIN wird durchgesetzt.
    const denied = await fetch('http://127.0.0.1:18080/stream/abc.mp3');
    assert.equal(denied.status, 404);

    const ws = new WebSocket('wss://127.0.0.1:18443/ws?pin=4711', { rejectUnauthorized: false });
    const states = [];
    let doneMsg = null;
    ws.on('message', (d, bin) => {
      if (bin) return;
      const m = JSON.parse(d);
      if (m.type === 'state') {
        states.push(m.state);
        if (m.state === 'done') doneMsg = m;
      }
      if (m.type === 'error') throw new Error(m.message);
    });
    await new Promise((r, j) => ws.once('open', r).once('error', j));

    const t0 = Date.now();
    ws.send(JSON.stringify({ type: 'start', targets: devices.map((d) => d.id), volume: 55 }));
    while (!states.includes('live')) {
      assert.ok(Date.now() - t0 < 10000, `nicht live geworden: ${states.join(',')}`);
      await sleep(20);
    }
    const liveAfter = Date.now() - t0;

    // 1,5 s Mikrofon: 440-Hz-Ton in 20-ms-Paketen, wie der Browser-Worklet sie schickt.
    let phase = 0;
    for (let f = 0; f < 75; f++) {
      const pcm = new Int16Array(960);
      for (let i = 0; i < 960; i++) pcm[i] = Math.sin((phase++ * 2 * Math.PI * 440) / 48000) * 12000;
      ws.send(Buffer.from(pcm.buffer));
      await sleep(20);
    }
    ws.send(JSON.stringify({ type: 'stop' }));
    while (!doneMsg) {
      assert.ok(Date.now() - t0 < 20000, 'Durchsage nicht beendet');
      await sleep(50);
    }
    while (!sonos.stream.done || (!fast && !cast.stream.done)) await sleep(50);
    ws.close();

    const seq = states.filter((s, i) => s !== 'done' && s !== states[i - 1]);
    assert.deepEqual(seq, ['idle', 'connecting', 'chime', 'live', 'ending', 'idle']);
    assert.ok(liveAfter < 4000, `Bereitschaft dauerte ${liveAfter} ms`);

    // Stream: wie Internetradio, ohne Chunked-Encoding.
    assert.equal(sonos.stream.headers['content-type'], fast ? 'audio/wav' : 'audio/mpeg');
    assert.equal(sonos.stream.headers['transfer-encoding'], undefined);

    for (const [name, s] of [['Sonos', sonos], ['Cast', cast]]) {
      const pcm = !fast ? decodeMp3(s.stream.bytes) : name === 'Sonos' ? left(s.stream.bytes.subarray(44)) : left(Buffer.concat(s.rtp.pcm));
      const seconds = pcm.length / 48000;
      assert.ok(seconds > 1.9, `${name}: nur ${seconds.toFixed(2)} s Audio`);
      // Mikrofon-Ton muss im Stream ankommen.
      let best = 0;
      for (let i = 0; i + 4800 <= pcm.length; i += 2400) best = Math.max(best, toneShare(pcm, i, 4800, 440));
      assert.ok(best > 0.8, `${name}: 440-Hz-Anteil nur ${best.toFixed(2)}`);
      // Gong (784 Hz) davor.
      let chime = 0;
      for (let i = 0; i + 4800 <= pcm.length; i += 2400) chime = Math.max(chime, toneShare(pcm, i, 4800, 784));
      assert.ok(chime > 0.3, `${name}: kein Gong (${chime.toFixed(2)})`);
    }

    // Sonos: Durchsage gestartet, danach Queue, Titel, Position, Lautstärke und Wiedergabe zurück.
    const acts = sonos.calls.map((c) => c.action);
    const setUri = sonos.calls.filter((c) => c.action === 'SetAVTransportURI');
    if (fast) {
      assert.match(setUri[0].args.CurrentURI, /^http:\/\/127\.0\.0\.1:18080\/stream\/[a-f0-9]+\.wav$/);
      assert.match(setUri[0].args.CurrentURIMetaData, /audio\/wav/);
      assert.equal(sonos.stream.bytes.toString('latin1', 0, 4), 'RIFF');
      // Echtzeit: verlorene Pakete wurden nachgeschickt, keine Lücke, Sender Reports laufen.
      assert.ok(cast.rtp.dropped > 3);
      assert.equal(cast.rtp.checkpoint, cast.rtp.max);
      assert.ok(cast.rtp.reports >= 4);
      assert.equal(cast.rtp.offer.targetDelay, 200);
    } else assert.match(setUri[1].args.CurrentURI, /^x-rincon-mp3radio:\/\/127\.0\.0\.1:18080\/stream\/[a-f0-9]+\.mp3$/);
    assert.equal(setUri.at(-1).args.CurrentURI, 'x-rincon-queue:RINCON_FAKE#0');
    assert.ok(sonos.calls.some((c) => c.action === 'SetVolume' && c.args.DesiredVolume === '55'));
    assert.ok(sonos.calls.some((c) => c.action === 'Seek' && c.args.Unit === 'TRACK_NR' && c.args.Target === '3'));
    assert.ok(sonos.calls.some((c) => c.action === 'Seek' && c.args.Unit === 'REL_TIME' && c.args.Target === '0:01:23'));
    assert.equal(sonos.state.volume, 22);
    assert.equal(acts.at(-1), 'Play');
    assert.equal(sonos.state.transport, 'PLAYING');

    // Cast: Lautstärke gesetzt und zurückgesetzt, App gestoppt, Hinweis auf beendete Spotify-Wiedergabe.
    assert.equal(cast.calls.some((c) => c.type === 'OFFER'), fast);
    if (!fast) assert.ok(cast.calls.some((c) => c.type === 'LOAD' && c.data.media.streamType === 'LIVE' && c.dest === 'transport-1'));
    assert.ok(cast.calls.some((c) => c.type === 'STOP' && c.data.sessionId === 'sess-1'));
    assert.equal(cast.state.level, 0.3);
    const castSummary = doneMsg.devices.find((d) => d.kind === 'cast');
    assert.equal(castSummary.status, 'restored');
    assert.match(castSummary.warnings.join(' '), /Spotify/);
    assert.equal(doneMsg.devices.find((d) => d.kind === 'sonos').status, 'restored');
    assert.equal(app.announcer.busy, false);
  } finally {
    app.close();
    sonos.server.close();
    sonos.server.closeAllConnections();
    cast.server.close();
  }
});

test('Zweite Durchsage wird abgewiesen, falscher PIN auch', { timeout: 15000 }, async () => {
  const sonos = await fakeSonos();
  const devices = [{ id: 'sonos:X', kind: 'sonos', name: 'Bad', host: '127.0.0.1', port: sonos.port }];
  const registry = { list: () => devices, get: (id) => devices.find((d) => d.id === id), refresh: async () => devices, lastScan: Date.now() };
  const cfg = { ...config, httpPort: 18081, httpsPort: 18444, advertiseIp: '127.0.0.1', dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'rv-data-')), accessPin: '1', tailMs: 100 };
  const app = await createApp(cfg, { registry });
  await app.listen();
  try {
    const bad = new WebSocket('wss://127.0.0.1:18444/ws?pin=2', { rejectUnauthorized: false });
    const err = await new Promise((r) => bad.once('unexpected-response', (_, res) => r(res.statusCode)).once('error', () => r('error')));
    assert.equal(err, 401);
    const api = await fetch('https://127.0.0.1:18444/api/devices', { headers: { 'x-pin': '2' } }).catch(() => null);
    // fetch lehnt das selbstsignierte Zertifikat ab; das ist korrekt, der Browser vertraut nach CA-Installation.
    assert.equal(api, null);

    const open = (u) => new Promise((r) => { const w = new WebSocket(u, { rejectUnauthorized: false }); w.once('open', () => r(w)); });
    const a = await open('wss://127.0.0.1:18444/ws?pin=1');
    const b = await open('wss://127.0.0.1:18444/ws?pin=1');
    const bMsgs = [];
    b.on('message', (d) => bMsgs.push(JSON.parse(d)));
    a.send(JSON.stringify({ type: 'start', targets: ['sonos:X'] }));
    await sleep(200);
    b.send(JSON.stringify({ type: 'start', targets: ['sonos:X'] }));
    await sleep(300);
    assert.ok(bMsgs.some((m) => m.type === 'error' && m.code === 'BUSY'));
    assert.ok(bMsgs.some((m) => m.type === 'state' && m.state !== 'idle' && m.mine === false));
    // Verbindungsabbruch des Sprechers beendet die Durchsage.
    a.terminate();
    for (let i = 0; i < 100 && app.announcer.busy; i++) await sleep(50);
    assert.equal(app.announcer.busy, false);
    b.close();
  } finally {
    app.close();
    sonos.server.close();
    sonos.server.closeAllConnections();
  }
});

test('Ingress: nur der Supervisor kommt durch, ohne PIN, kein Direktzugriff', { timeout: 15000 }, async () => {
  const registry = { list: () => [], get: () => null, refresh: async () => [], lastScan: 1 };
  const base = { ...config, httpsPort: -1, advertiseIp: '127.0.0.1', accessPin: 'x' };
  const ok = await createApp({ ...base, httpPort: 18083, ingressPort: 18093, ingressAllow: '127.0.0.1' }, { registry });
  const blocked = await createApp({ ...base, httpPort: 18084, ingressPort: 18094 }, { registry });
  await ok.listen();
  await blocked.listen();
  try {
    const info = await (await fetch('http://127.0.0.1:18093/api/info')).json();
    assert.equal(info.pinRequired, false);
    assert.equal(info.ingress, true);
    assert.equal((await fetch('http://127.0.0.1:18093/api/devices')).status, 200);
    const ws = new WebSocket('ws://127.0.0.1:18093/ws');
    await new Promise((r, j) => ws.once('open', r).once('error', j));
    ws.close();
    assert.equal((await fetch('http://127.0.0.1:18094/api/info')).status, 403);
    const denied = new WebSocket('ws://127.0.0.1:18094/ws');
    assert.equal(await new Promise((r) => denied.once('error', (e) => r(/401/.test(e.message))).once('open', () => r(false))), true);
    // Stream-Port liefert weder Oberfläche noch API.
    assert.equal((await fetch('http://127.0.0.1:18083/api/devices')).status, 404);
  } finally {
    ok.close();
    blocked.close();
  }
});

test('Kurze Durchsage: erst zurücksetzen, wenn ein langsamer Lautsprecher fertig ist', { timeout: 20000 }, async () => {
  const { Announcer } = await import('../src/announcer.js');
  const t0 = Date.now();
  let playAt, restoredAt;
  // Fängt wie der echte Sonos erst nach 3 s an und spielt dann 2 s.
  const player = {
    snapshot: async () => {},
    play: async () => { playAt = Date.now(); },
    playState: async () => { const d = Date.now() - playAt; return d < 3000 ? 'waiting' : d < 5000 ? 'playing' : 'stopped'; },
    restore: async () => { restoredAt = Date.now(); return []; },
  };
  const dev = { id: 'x', kind: 'sonos', name: 'Langsam', host: '127.0.0.1' };
  const a = new Announcer({ registry: { get: () => dev }, streamBaseFor: async () => 'http://x', cfg: { ...config, connectTimeoutMs: 200, chime: false, tailMs: 3000 }, makePlayer: () => player });
  a.start({ targetIds: ['x'], owner: 'o' });
  await sleep(1000);
  a.stop('o');
  while (a.busy) await sleep(50);
  assert.ok(restoredAt - playAt >= 4900, `zu früh gestoppt: ${restoredAt - playAt} ms`);
  assert.ok(Date.now() - t0 < 8000);
});
