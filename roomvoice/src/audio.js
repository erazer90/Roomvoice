// Audio-Pipeline einer Durchsage: Mikrofon-PCM -> Jitterpuffer -> Echtzeittakt -> Ausgänge.
// Ausgänge: 'frame'-Ereignisse (Cast-Echtzeit), WAV per HTTP (Sonos, schnell), MP3 per HTTP (Rückfallweg, ffmpeg startet erst bei Bedarf).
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
    { f: 784, start: 0, dur: 0.32 }, // G5
    { f: 523.25, start: 0.2, dur: 0.4 }, // C5
  ];
  const total = Math.ceil(sr * 0.6);
  const pcm = new Int16Array(total);
  for (const n of notes) {
    const s0 = Math.floor(n.start * sr);
    const len = Math.floor(n.dur * sr);
    for (let i = 0; i < len && s0 + i < total; i++) {
      const t = i / sr;
      const env = Math.min(1, t / 0.01) * Math.exp(-t * 7);
      const v = Math.sin(2 * Math.PI * n.f * t) * 0.6 + Math.sin(4 * Math.PI * n.f * t) * 0.15;
      pcm[s0 + i] = Math.max(-32767, Math.min(32767, pcm[s0 + i] + v * env * 0.5 * 32767));
    }
  }
  return Buffer.from(pcm.buffer);
}

// FIFO für PCM-Bytes mit Vorpuffer gegen Netzwerk-Jitter.
export class JitterBuffer {
  constructor({ prebufferMs = 120, maxMs = 400 } = {}) {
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

// WAV-Kopf für einen Strom ohne bekanntes Ende. 2 GB minus Reserve, weil manche Geräte mit Vorzeichen rechnen.
export const WAV_LENGTH = 0x7fffff00;
export function wavHeader({ sampleRate = AUDIO.sampleRate, channels = 2 } = {}) {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(WAV_LENGTH - 8, 4);
  h.write('WAVEfmt ', 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(channels, 22);
  h.writeUInt32LE(sampleRate, 24);
  h.writeUInt32LE(sampleRate * channels * BYTES_PER_SAMPLE, 28);
  h.writeUInt16LE(channels * BYTES_PER_SAMPLE, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36);
  h.writeUInt32LE(WAV_LENGTH - 44, 40);
  return h;
}

export function monoToStereo(mono) {
  const out = Buffer.allocUnsafe(mono.length * 2);
  for (let i = 0; i < mono.length; i += 2) {
    const v = mono.readInt16LE(i);
    out.writeInt16LE(v, i * 2);
    out.writeInt16LE(v, i * 2 + 2);
  }
  return out;
}

// Verteilt einen Bytestrom an HTTP-Hörer. Spät verbindende bekommen einen kurzen Rückpuffer.
class Output {
  constructor({ backlogMax, header = null, maxPending }) {
    this.backlogMax = backlogMax;
    this.header = header;
    this.maxPending = maxPending;
    this.backlog = [];
    this.backlogLen = 0;
    this.clients = new Set();
    this.closed = false;
  }

  write(chunk) {
    this.backlog.push(chunk);
    this.backlogLen += chunk.length;
    while (this.backlog.length > 1 && this.backlogLen - this.backlog[0].length >= this.backlogMax) {
      this.backlogLen -= this.backlog.shift().length;
    }
    for (const res of this.clients) {
      // Langsame Clients nicht unbegrenzt puffern lassen.
      if (res.writableLength > this.maxPending) {
        res.destroy();
        this.clients.delete(res);
        continue;
      }
      res.write(chunk);
    }
  }

  attach(res) {
    if (this.header) res.write(this.header);
    for (const c of this.backlog) res.write(c);
    this.clients.add(res);
    res.on('close', () => this.clients.delete(res));
  }

  end() {
    this.closed = true;
    for (const res of this.clients) res.end();
    this.clients.clear();
  }

  destroy() {
    this.closed = true;
    for (const res of this.clients) res.destroy();
    this.clients.clear();
  }
}

// Eine laufende Audiosendung. Quelle: 'silence' | 'chime' | 'mic'.
// Ereignisse: 'frame' (20 ms PCM16 mono), 'end', 'listener', 'chimeDone', 'error'.
export class AudioStream extends EventEmitter {
  constructor({ id, bitrateKbps = config.bitrateKbps, backlogMs = config.backlogMs } = {}) {
    super();
    this.id = id;
    this.bitrate = bitrateKbps;
    this.outputs = {
      // Alles, was hier im Voraus geschickt wird, bleibt dauerhaft Verzögerung. Deshalb knapp halten.
      wav: new Output({ backlogMax: bytesForMs(100) * 2, header: wavHeader(), maxPending: bytesForMs(2000) * 2 }),
      mp3: new Output({ backlogMax: Math.round((bitrateKbps * 1000 * backlogMs) / 8000), maxPending: 512 * 1024 }),
    };
    this.mode = 'silence';
    this.jitter = new JitterBuffer();
    this.chime = null;
    this.ended = false;
    this.mic = { packets: 0, peak: 0 };
  }

  start() {
    this.#startClock();
    return this;
  }

  #startMp3() {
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
    this.ff.stdout.on('data', (chunk) => this.outputs.mp3.write(chunk));
    this.ff.on('close', () => this.outputs.mp3.end());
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
    if (this.ended) return;
    this.outputs.wav.write(monoToStereo(buf));
    if (this.ff?.stdin.writable) this.ff.stdin.write(buf);
    this.emit('frame', buf);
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

  // Beendet die Sendung nach kurzer Stille. Was noch im Jitterpuffer liegt, wird vorher ausgespielt.
  finish(trailMs = 400) {
    if (this.ended || this.finishing) return;
    this.finishing = true;
    setTimeout(() => {
      this.mode = 'silence';
    }, Math.min(trailMs, 200));
    setTimeout(() => this.#end(false), trailMs);
  }

  kill() {
    this.#end(true);
    try {
      this.ff?.kill('SIGKILL');
    } catch {}
  }

  #end(hard) {
    clearInterval(this.clock);
    const first = !this.ended;
    this.ended = true;
    if (hard) for (const o of Object.values(this.outputs)) o.destroy();
    else {
      this.outputs.wav.end();
      if (this.ff) this.ff.stdin.end();
      else this.outputs.mp3.end();
    }
    if (first) this.emit('end');
  }

  // Kann noch jemand diesen Strom abholen?
  open(format) {
    return !this.ended && !this.outputs[format].closed;
  }

  // Hängt einen HTTP-Response als Hörer an.
  attach(res, remote, format = 'mp3') {
    if (!this.open(format)) return false;
    if (format === 'mp3' && !this.ff) this.#startMp3();
    this.outputs[format].attach(res);
    this.emit('listener', remote, format);
    return true;
  }
}
