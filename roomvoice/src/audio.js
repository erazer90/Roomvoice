// Audio-Pipeline einer Durchsage: Mikrofon-PCM -> Jitterpuffer -> Echtzeittakt -> ffmpeg (MP3) -> HTTP-Clients.
// Es wird nichts auf Datenträger geschrieben. Alle Puffer liegen nur im Arbeitsspeicher und enden mit der Durchsage.
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { AUDIO, config } from './config.js';
import { logger } from './log.js';

const log = logger('audio');
const BYTES_PER_SAMPLE = 2;
const bytesForMs = (ms) => Math.round((AUDIO.sampleRate * ms) / 1000) * BYTES_PER_SAMPLE;

// Zweiklang-Gong als PCM16 mono 48 kHz.
export function makeChime() {
  const sr = AUDIO.sampleRate;
  const notes = [
    { f: 784, start: 0, dur: 0.45 }, // G5
    { f: 523.25, start: 0.32, dur: 0.7 }, // C5
  ];
  const total = Math.ceil(sr * 1.05);
  const pcm = new Int16Array(total);
  for (const n of notes) {
    const s0 = Math.floor(n.start * sr);
    const len = Math.floor(n.dur * sr);
    for (let i = 0; i < len && s0 + i < total; i++) {
      const t = i / sr;
      const env = Math.min(1, t / 0.01) * Math.exp(-t * 4.5);
      const v = Math.sin(2 * Math.PI * n.f * t) * 0.6 + Math.sin(4 * Math.PI * n.f * t) * 0.15;
      pcm[s0 + i] = Math.max(-32767, Math.min(32767, pcm[s0 + i] + v * env * 0.5 * 32767));
    }
  }
  return Buffer.from(pcm.buffer);
}

// FIFO für PCM-Bytes mit Vorpuffer gegen Netzwerk-Jitter.
export class JitterBuffer {
  constructor({ prebufferMs = 120, maxMs = 1500 } = {}) {
    this.chunks = [];
    this.length = 0;
    this.prebuffer = bytesForMs(prebufferMs);
    this.max = bytesForMs(maxMs);
    this.waiting = true;
    this.underruns = 0;
  }

  push(buf) {
    if (buf.length % 2) buf = buf.subarray(0, buf.length - 1);
    if (!buf.length) return;
    this.chunks.push(buf);
    this.length += buf.length;
    // Läuft der Puffer voll (Taktdrift, Burst), älteste Daten verwerfen statt Latenz aufzubauen.
    if (this.length > this.max) this.drop(this.length - this.prebuffer);
  }

  drop(n) {
    while (n > 0 && this.chunks.length) {
      const c = this.chunks[0];
      if (c.length <= n) {
        this.chunks.shift();
        this.length -= c.length;
        n -= c.length;
      } else {
        this.chunks[0] = c.subarray(n);
        this.length -= n;
        n = 0;
      }
    }
  }

  // Liefert genau n Bytes. Fehlende Daten werden mit Stille aufgefüllt.
  pull(n) {
    const out = Buffer.alloc(n);
    if (this.waiting) {
      if (this.length < this.prebuffer) return out;
      this.waiting = false;
    }
    let off = 0;
    while (off < n && this.chunks.length) {
      const c = this.chunks[0];
      const take = Math.min(c.length, n - off);
      c.copy(out, off, 0, take);
      off += take;
      if (take === c.length) this.chunks.shift();
      else this.chunks[0] = c.subarray(take);
      this.length -= take;
    }
    if (off < n) {
      this.waiting = true;
      this.underruns++;
    }
    return out;
  }

  clear() {
    this.chunks = [];
    this.length = 0;
    this.waiting = true;
  }
}

// Eine laufende Audiosendung. Quelle: 'silence' | 'chime' | 'mic'.
export class AudioStream extends EventEmitter {
  constructor({ id, bitrateKbps = config.bitrateKbps, backlogMs = config.backlogMs } = {}) {
    super();
    this.id = id;
    this.bitrate = bitrateKbps;
    this.backlogMax = Math.round((bitrateKbps * 1000 * backlogMs) / 8000);
    this.backlog = [];
    this.backlogLen = 0;
    this.clients = new Set();
    this.mode = 'silence';
    this.jitter = new JitterBuffer();
    this.chime = null;
    this.ended = false;
    this.closed = false;
    this.bytesOut = 0;
    this.mic = { packets: 0, peak: 0 };
  }

  start() {
    const args = [
      '-hide_banner', '-loglevel', 'error',
      // Kein Probing: das Format ist bekannt. Spart ~150 ms Latenz.
      '-probesize', '32', '-analyzeduration', '0',
      '-f', 's16le', '-ar', String(AUDIO.sampleRate), '-ac', String(AUDIO.channels), '-i', 'pipe:0',
      '-c:a', 'libmp3lame', '-b:a', `${this.bitrate}k`, '-ar', String(AUDIO.sampleRate), '-ac', '1',
      '-write_xing', '0', '-id3v2_version', '0',
      '-flush_packets', '1',
      '-f', 'mp3', 'pipe:1',
    ];
    this.ff = spawn(config.ffmpegPath, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    this.ff.on('error', (err) => {
      log.error('ffmpeg nicht startbar:', err.message);
      this.emit('error', err);
    });
    this.ff.stderr.on('data', (d) => log.warn('ffmpeg:', d.toString().trim()));
    this.ff.stdin.on('error', () => {});
    this.ff.stdout.on('data', (chunk) => this.#broadcast(chunk));
    this.ff.on('close', () => {
      this.closed = true;
      for (const res of this.clients) res.end();
      this.clients.clear();
      this.emit('closed');
    });
    this.#startClock();
    return this;
  }

  // Echtzeittakt: produziert unabhängig vom Netz-Jitter konstant 48 kHz, damit die Lautsprecher nie aushungern.
  #startClock() {
    const frame = bytesForMs(AUDIO.frameMs);
    this.t0 = process.hrtime.bigint();
    this.produced = 0; // Samples
    this.clock = setInterval(() => {
      const elapsedNs = Number(process.hrtime.bigint() - this.t0);
      const due = Math.floor((elapsedNs * AUDIO.sampleRate) / 1e9) - this.produced;
      const frameSamples = frame / BYTES_PER_SAMPLE;
      const frames = Math.floor(due / frameSamples);
      for (let i = 0; i < frames; i++) this.#writeFrame(frame);
    }, 10);
  }

  #writeFrame(n) {
    let buf;
    if (this.mode === 'chime' && this.chime) {
      buf = Buffer.alloc(n);
      const take = Math.min(n, this.chime.length - this.chimePos);
      this.chime.copy(buf, 0, this.chimePos, this.chimePos + take);
      this.chimePos += take;
      if (this.chimePos >= this.chime.length) {
        this.mode = 'silence';
        this.chime = null;
        queueMicrotask(() => this.emit('chimeDone'));
      }
    } else if (this.mode === 'mic') {
      buf = this.jitter.pull(n);
    } else {
      buf = Buffer.alloc(n);
    }
    this.produced += n / BYTES_PER_SAMPLE;
    if (!this.ended && this.ff?.stdin.writable) this.ff.stdin.write(buf);
  }

  playChime(pcm = makeChime()) {
    this.chime = pcm;
    this.chimePos = 0;
    this.mode = 'chime';
  }

  goLive() {
    this.jitter.clear();
    this.mode = 'mic';
  }

  pushMic(buf) {
    if (this.mode !== 'mic') return;
    this.mic.packets++;
    for (let i = 0; i + 1 < buf.length; i += 2) {
      const v = Math.abs(buf.readInt16LE(i));
      if (v > this.mic.peak) this.mic.peak = v;
    }
    this.jitter.push(buf);
  }

  // Beendet die Sendung nach kurzer Stille, damit das letzte Wort nicht im Encoder hängen bleibt.
  finish(trailMs = 400) {
    if (this.ended) return;
    this.mode = 'silence';
    setTimeout(() => {
      clearInterval(this.clock);
      this.ended = true;
      this.ff?.stdin.end();
    }, trailMs);
  }

  kill() {
    clearInterval(this.clock);
    this.ended = true;
    try {
      this.ff?.kill('SIGKILL');
    } catch {}
    for (const res of this.clients) res.destroy();
    this.clients.clear();
  }

  #broadcast(chunk) {
    this.bytesOut += chunk.length;
    this.backlog.push(chunk);
    this.backlogLen += chunk.length;
    while (this.backlog.length > 1 && this.backlogLen - this.backlog[0].length >= this.backlogMax) {
      this.backlogLen -= this.backlog.shift().length;
    }
    for (const res of this.clients) {
      // Langsame Clients nicht unbegrenzt puffern lassen.
      if (res.writableLength > 512 * 1024) {
        res.destroy();
        this.clients.delete(res);
        continue;
      }
      res.write(chunk);
    }
  }

  // Hängt einen HTTP-Response als Hörer an.
  attach(res, remote) {
    if (this.closed) return false;
    for (const c of this.backlog) res.write(c);
    this.clients.add(res);
    res.on('close', () => this.clients.delete(res));
    this.emit('listener', remote);
    return true;
  }
}
