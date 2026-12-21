// Google Cast Streaming (nur Audio): Opus in RTP über UDP, AES-128-CTR-verschlüsselt, mit Rückmeldung und Nachsenden.
// Dasselbe Verfahren nutzt Chrome beim Übertragen eines Tabs. Paketaufbau wie in openscreen und
// Nerahikada/chromecast-sink (MIT), dort an einem Nest Mini geprüft.
import dgram from 'node:dgram';
import { createCipheriv, randomBytes, randomInt } from 'node:crypto';
import OpusScript from 'opusscript';
import { AUDIO } from '../config.js';
import { monoToStereo } from '../audio.js';

const PAYLOAD_TYPE = 127;
export const FRAME_SAMPLES = 480; // 10 ms
const BITRATE = 128000;
const HISTORY = 120; // openscreen erlaubt höchstens 120 unbestätigte Frames
const RTCP_INTERVAL_MS = 500; // Ohne regelmäßige Sender Reports beendet der Lautsprecher die Sitzung.
const RESEND_MIN_MS = 20;
const STALL_MS = 300;
const NTP_OFFSET = 2208988800;

export function buildOffer({ seqNum, targetDelayMs }) {
  const session = { ssrc: randomInt(1, 0x7fffffff), aesKey: randomBytes(16), aesIvMask: randomBytes(16), targetDelayMs };
  const offer = {
    type: 'OFFER',
    seqNum,
    offer: {
      castMode: 'mirroring',
      receiverGetStatus: true,
      supportedStreams: [
        {
          index: 0,
          type: 'audio_source',
          codecName: 'opus',
          rtpProfile: 'cast',
          rtpPayloadType: PAYLOAD_TYPE,
          ssrc: session.ssrc,
          targetDelay: targetDelayMs,
          aesKey: session.aesKey.toString('hex'),
          aesIvMask: session.aesIvMask.toString('hex'),
          timeBase: `1/${AUDIO.sampleRate}`,
          bitRate: BITRATE,
          sampleRate: AUDIO.sampleRate,
          channels: 2,
          receiverRtcpEventLog: false,
        },
      ],
    },
  };
  return { offer, session };
}

// CTR ist symmetrisch: dieselbe Funktion ver- und entschlüsselt.
export function cryptFrame(key, ivMask, frameId, data) {
  const nonce = Buffer.alloc(16);
  nonce.writeUInt32BE(frameId >>> 0, 8);
  for (let i = 0; i < 16; i++) nonce[i] ^= ivMask[i];
  const c = createCipheriv('aes-128-ctr', key, nonce);
  return Buffer.concat([c.update(data), c.final()]);
}

export function rtpPacket({ frameId, timestamp, ssrc, payload }) {
  const h = Buffer.alloc(19);
  h[0] = 0x80;
  h[1] = 0x80 | PAYLOAD_TYPE;
  h.writeUInt16BE(frameId & 0xffff, 2);
  h.writeUInt32BE(timestamp >>> 0, 4);
  h.writeUInt32BE(ssrc, 8);
  h[12] = 0xc0; // Keyframe + Referenzframe vorhanden
  h[13] = frameId & 0xff;
  // 14–17: Paketnummer 0 von 0, ein Frame passt immer in ein Paket.
  h[18] = frameId & 0xff;
  return Buffer.concat([h, payload]);
}

export function senderReport({ ssrc, timeMs, timestamp, packets, octets }) {
  const b = Buffer.alloc(28);
  b[0] = 0x80;
  b[1] = 200;
  b.writeUInt16BE(6, 2);
  b.writeUInt32BE(ssrc, 4);
  const sec = Math.floor(timeMs / 1000);
  b.writeUInt32BE((sec + NTP_OFFSET) >>> 0, 8);
  b.writeUInt32BE(Math.floor(((timeMs - sec * 1000) / 1000) * 2 ** 32) >>> 0, 12);
  b.writeUInt32BE(timestamp >>> 0, 16);
  b.writeUInt32BE(packets >>> 0, 20);
  b.writeUInt32BE(octets >>> 0, 24);
  return b;
}

// Liest die Cast-Rückmeldung aus einem RTCP-Paketverbund. Null, wenn keine für uns dabei ist.
export function parseFeedback(buf, ssrc) {
  let pos = 0;
  while (pos + 4 <= buf.length) {
    if (buf[pos] >> 6 !== 2) return null;
    const len = (buf.readUInt16BE(pos + 2) + 1) * 4;
    const p = buf.subarray(pos, pos + len);
    pos += len;
    if (p.length < 20 || p[1] !== 206 || (p[0] & 0x1f) !== 15) continue;
    if (p.readUInt32BE(8) !== ssrc || p.toString('latin1', 12, 16) !== 'CAST') continue;
    const lost = [];
    for (let i = 0, o = 20; i < p[17] && o + 4 <= p.length; i++, o += 4) lost.push(p[o]);
    return { checkpoint: p[16], delayMs: p.readUInt16BE(18), lost };
  }
  return null;
}

export class CastAudioSender {
  constructor({ host, port, ssrc, aesKey, aesIvMask, targetDelayMs }) {
    Object.assign(this, { host, port, ssrc, aesKey, aesIvMask, targetDelayMs });
    this.nextFrame = 0;
    this.timestamp = 0; // läuft auch weiter, wenn Frames ausgelassen werden
    this.checkpoint = -1;
    this.checkpointAt = 0;
    this.history = new Map();
    this.stats = { octets: 0, resent: 0, skipped: 0, delayMs: null };
    this.done = false;
  }

  // Löst auf, sobald der Lautsprecher den Empfang bestätigt.
  start(stream, { timeoutMs = 2500 } = {}) {
    this.stream = stream;
    this.opus = new OpusScript(AUDIO.sampleRate, 2, OpusScript.Application.AUDIO);
    this.opus.setBitrate(BITRATE);
    this.sock = dgram.createSocket('udp4');
    this.sock.on('message', (m, from) => from.address === this.host && this.#onRtcp(m));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Lautsprecher bestätigt keinen Empfang')), timeoutMs);
      const fail = (err) => {
        clearTimeout(timer);
        reject(err);
      };
      this.onAlive = () => {
        clearTimeout(timer);
        resolve();
      };
      this.sock.on('error', fail);
      this.sock.bind(0, () => {
        if (this.closed || stream.ended) return fail(new Error('Durchsage schon beendet'));
        this.t0 = Date.now();
        this.onFrame = (pcm) => this.#onPcm(pcm);
        this.onEnd = () => {
          fail(new Error('Durchsage schon beendet'));
          this.endTimer = setTimeout(() => (this.done = true), this.targetDelayMs + 200);
        };
        stream.on('frame', this.onFrame);
        stream.once('end', this.onEnd);
        this.#report();
        this.reportTimer = setInterval(() => this.#report(), RTCP_INTERVAL_MS);
        this.stallTimer = setInterval(() => this.#unstall(), 100);
      });
    });
  }

  #send(buf) {
    if (!this.closed) this.sock.send(buf, this.port, this.host, () => {});
  }

  #report() {
    // Uhrzeit und Zeitstempel gehören zum selben Moment. Daraus berechnet der Lautsprecher, wann er was spielt.
    const timeMs = this.t0 + (this.timestamp * 1000) / AUDIO.sampleRate;
    this.#send(senderReport({ ssrc: this.ssrc, timeMs, timestamp: this.timestamp, packets: this.nextFrame, octets: this.stats.octets }));
  }

  #onPcm(mono) {
    const pcm = monoToStereo(mono);
    const size = FRAME_SAMPLES * 4;
    for (let o = 0; o + size <= pcm.length; o += size) this.#sendFrame(pcm.subarray(o, o + size));
  }

  #sendFrame(pcm) {
    const timestamp = this.timestamp;
    this.timestamp += FRAME_SAMPLES;
    // Lautsprecher hängt: Frames auslassen, ohne die Frame-Nummer zu erhöhen, sonst verliert er den Schlüsselstrom.
    if (this.nextFrame - this.checkpoint > HISTORY) {
      this.stats.skipped++;
      return;
    }
    const opus = Buffer.from(this.opus.encode(pcm, FRAME_SAMPLES));
    const frameId = this.nextFrame++;
    this.stats.octets += opus.length;
    const packet = rtpPacket({ frameId, timestamp, ssrc: this.ssrc, payload: cryptFrame(this.aesKey, this.aesIvMask, frameId, opus) });
    this.history.set(frameId, { packet, at: Date.now() });
    this.#send(packet);
  }

  #resend(frameId, minMs = RESEND_MIN_MS) {
    const h = this.history.get(frameId);
    if (!h || Date.now() - h.at < minMs) return;
    h.at = Date.now();
    this.stats.resent++;
    this.#send(h.packet);
  }

  #onRtcp(msg) {
    const fb = parseFeedback(msg, this.ssrc);
    const last = this.nextFrame - 1;
    if (!fb || last < 0) return;
    this.stats.delayMs = fb.delayMs;
    // Nur die unteren 8 Bit kommen an: größte Nummer <= letztem gesendeten Frame.
    const checkpoint = last - ((last - fb.checkpoint) & 0xff);
    if (checkpoint > this.checkpoint) {
      for (let f = this.checkpoint; f <= checkpoint; f++) this.history.delete(f);
      this.checkpoint = checkpoint;
      this.checkpointAt = Date.now();
    }
    for (const id of fb.lost) this.#resend(this.checkpoint + ((id - this.checkpoint) & 0xff));
    if (this.checkpoint >= 0) this.onAlive();
  }

  // Kommt der Lautsprecher nicht voran, die ältesten fehlenden Frames von selbst nachschicken.
  #unstall() {
    if (this.checkpoint >= this.nextFrame - 1 || Date.now() - (this.checkpointAt || this.t0) < STALL_MS) return;
    for (let f = this.checkpoint + 1; f <= this.checkpoint + 4; f++) this.#resend(f, STALL_MS);
  }

  summary() {
    const { resent, skipped, delayMs } = this.stats;
    return `${this.nextFrame} Pakete, ${resent} nachgesendet, ${skipped} ausgelassen, Puffer ${delayMs ?? '?'} ms`;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.reportTimer);
    clearInterval(this.stallTimer);
    clearTimeout(this.endTimer);
    if (this.onFrame) this.stream.off('frame', this.onFrame);
    if (this.onEnd) this.stream.off('end', this.onEnd);
    this.opus?.delete();
    try {
      this.sock?.close();
    } catch {}
  }
}
