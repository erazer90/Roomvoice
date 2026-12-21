// Direkte Cast-Verbindung (TLS, Port 8009) zu Nest/Google-Home-Lautsprechern und Lautsprechergruppen.
import tls from 'node:tls';
import { EventEmitter } from 'node:events';
import { randomInt } from 'node:crypto';
import { config } from '../config.js';
import { fastPath } from '../fastpath.js';
import { CastAudioSender, buildOffer } from './streaming.js';
import { AUDIO_STREAMING_RECEIVER, DEFAULT_MEDIA_RECEIVER, FrameReader, NS, encodeMessage } from './protocol.js';
import { logger } from '../log.js';

const log = logger('cast');
const SENDER = 'sender-roomvoice';

export class CastClient extends EventEmitter {
  constructor({ host, port = 8009, timeoutMs = 8000 }) {
    super();
    this.host = host;
    this.port = port;
    this.timeoutMs = timeoutMs;
    this.requestId = 1;
    this.pending = new Map();
    this.connected = new Set();
  }

  connect() {
    return new Promise((resolve, reject) => {
      // Cast-Geräte nutzen selbstsignierte Zertifikate. Authentizität prüft Cast selbst nicht über die PKI.
      const sock = tls.connect({ host: this.host, port: this.port, rejectUnauthorized: false, timeout: this.timeoutMs });
      this.sock = sock;
      const reader = new FrameReader((m) => this.#onMessage(m));
      sock.once('secureConnect', () => {
        sock.setTimeout(0);
        this.#open('receiver-0');
        this.heartbeat = setInterval(() => this.send(NS.heartbeat, 'receiver-0', { type: 'PING' }), 5000);
        resolve(this);
      });
      sock.on('data', (d) => {
        try {
          reader.push(d);
        } catch (err) {
          log.warn(this.host, err.message);
          sock.destroy();
        }
      });
      sock.on('timeout', () => sock.destroy(new Error('Zeitüberschreitung')));
      sock.on('error', (err) => {
        reject(new Error(`Cast ${this.host}:${this.port}: ${err.code || err.message}`));
        this.#failAll(err);
      });
      sock.on('close', () => {
        clearInterval(this.heartbeat);
        this.#failAll(new Error('Verbindung geschlossen'));
        this.emit('close');
      });
    });
  }

  #open(dest) {
    if (this.connected.has(dest)) return;
    this.connected.add(dest);
    this.send(NS.connection, dest, { type: 'CONNECT', origin: {}, userAgent: 'Roomvoice', senderInfo: { sdkType: 2, version: '1', platform: 4 } });
  }

  send(namespace, dest, payload) {
    if (!this.sock || this.sock.destroyed) return;
    this.sock.write(encodeMessage({ sourceId: SENDER, destinationId: dest, namespace, payload }));
  }

  request(namespace, dest, payload) {
    const requestId = this.requestId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error(`${payload.type}: keine Antwort von ${this.host}`));
      }, this.timeoutMs);
      this.pending.set(requestId, { resolve, reject, timer });
      this.send(namespace, dest, { ...payload, requestId });
    });
  }

  #failAll(err) {
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(err);
      this.pending.delete(id);
    }
  }

  #onMessage(m) {
    const d = m.data;
    if (!d) return;
    if (m.namespace === NS.heartbeat && d.type === 'PING') {
      this.send(NS.heartbeat, m.sourceId, { type: 'PONG' });
      return;
    }
    if (d.requestId && this.pending.has(d.requestId)) {
      const p = this.pending.get(d.requestId);
      clearTimeout(p.timer);
      this.pending.delete(d.requestId);
      if (/FAILED|ERROR|INVALID/.test(d.type)) p.reject(new Error(`${d.type}${d.reason ? `: ${d.reason}` : ''}`));
      else p.resolve(d);
    }
    this.emit('message', m);
  }

  async getStatus() {
    const r = await this.request(NS.receiver, 'receiver-0', { type: 'GET_STATUS' });
    return r.status;
  }

  setVolume(volume) {
    return this.request(NS.receiver, 'receiver-0', { type: 'SET_VOLUME', volume });
  }

  // Startet eine Empfänger-App und wartet, bis sie läuft.
  async launch(appId, timeoutMs = this.timeoutMs) {
    const r = await this.request(NS.receiver, 'receiver-0', { type: 'LAUNCH', appId });
    let app = r.status?.applications?.find((a) => a.appId === appId && a.transportId);
    if (!app) {
      app = await new Promise((resolve, reject) => {
        const t = setTimeout(() => {
          this.off('message', on);
          reject(new Error(`Empfänger-App ${appId} startet nicht`));
        }, timeoutMs);
        const on = (m) => {
          const a = m.data?.status?.applications?.find((x) => x.appId === appId && x.transportId);
          if (a) {
            clearTimeout(t);
            this.off('message', on);
            resolve(a);
          }
        };
        this.on('message', on);
      });
    }
    this.#open(app.transportId);
    return app;
  }

  // Handelt eine Echtzeit-Übertragung aus. Antwort kommt ohne requestId, zugeordnet wird über seqNum.
  offer(transportId, payload, timeoutMs = 3000) {
    return new Promise((resolve, reject) => {
      const done = (fn, v) => {
        clearTimeout(timer);
        this.off('message', on);
        this.off('close', gone);
        fn(v);
      };
      const timer = setTimeout(() => done(reject, new Error('keine Antwort auf das Echtzeit-Angebot')), timeoutMs);
      const gone = () => done(reject, new Error('Verbindung geschlossen'));
      const on = (m) => {
        const d = m.data;
        if (m.namespace !== NS.webrtc || d?.type !== 'ANSWER' || (d.seqNum !== undefined && d.seqNum !== payload.seqNum)) return;
        const port = d.answer?.udpPort;
        if (d.result !== 'ok' || !(port > 0 && port < 65536) || !d.answer.sendIndexes?.includes(0)) {
          return done(reject, new Error(`Echtzeit-Angebot abgelehnt${d.error?.description ? `: ${d.error.description}` : ''}`));
        }
        done(resolve, d.answer);
      };
      this.on('message', on);
      this.on('close', gone);
      this.send(NS.webrtc, transportId, payload);
    });
  }

  load(transportId, { url, title = 'Durchsage' }) {
    return this.request(NS.media, transportId, {
      type: 'LOAD',
      autoplay: true,
      currentTime: 0,
      media: {
        contentId: url,
        contentUrl: url,
        contentType: 'audio/mpeg',
        streamType: 'LIVE',
        metadata: { metadataType: 0, title },
      },
    });
  }

  stopApp(sessionId) {
    return this.request(NS.receiver, 'receiver-0', { type: 'STOP', sessionId });
  }

  close() {
    clearInterval(this.heartbeat);
    try {
      this.sock?.end();
    } catch {}
  }
}

// Steuerung eines Cast-Ziels für eine Durchsage.
export class CastPlayer {
  constructor(device, cfg = config) {
    this.device = device;
    this.cfg = cfg;
  }

  async #client() {
    if (this.client && !this.client.sock?.destroyed) return this.client;
    this.client = await new CastClient({ host: this.device.host, port: this.device.port }).connect();
    return this.client;
  }

  async snapshot() {
    const c = await this.#client();
    const status = await c.getStatus();
    const app = status?.applications?.[0];
    this.snap = {
      level: status?.volume?.level ?? null,
      muted: !!status?.volume?.muted,
      app: app && !app.isIdleScreen ? { appId: app.appId, name: app.displayName } : null,
    };
    return this.snap;
  }

  async play({ url, volume, stream }) {
    const c = await this.#client();
    await c.setVolume({ level: Math.max(0, Math.min(1, volume / 100)) });
    if (this.snap?.muted) await c.setVolume({ muted: false });
    // Geräte mit Bildschirm brauchen einen anderen Empfänger und bleiben beim MP3-Weg.
    if (this.cfg.fast && stream && !this.device.isVideo && fastPath.allowed(this.device.id)) {
      try {
        return await this.#playRealtime(c, stream);
      } catch (err) {
        this.sender?.close();
        this.sender = null;
        if (stream.ended) return { ended: true };
        log.warn(`${this.device.name}: Echtzeit geht nicht (${err.message}), weiter mit MP3`);
        fastPath.block(this.device.id);
      }
    }
    this.mode = 'mp3';
    const app = await c.launch(DEFAULT_MEDIA_RECEIVER);
    this.sessionId = app.sessionId;
    this.mediaState = 'waiting';
    c.on('message', (m) => {
      const st = m.namespace === NS.media && m.data?.status?.[0]?.playerState;
      if (st) this.mediaState = st === 'PLAYING' ? 'playing' : st === 'IDLE' ? 'stopped' : 'waiting';
    });
    await c.load(app.transportId, { url: `${url}.mp3` });
    return { ready: false };
  }

  async #playRealtime(c, stream) {
    const app = await c.launch(AUDIO_STREAMING_RECEIVER, 5000);
    this.sessionId = app.sessionId;
    const { offer, session } = buildOffer({ seqNum: randomInt(1, 1e6), targetDelayMs: this.cfg.castDelayMs });
    const answer = await c.offer(app.transportId, offer);
    const t0 = Date.now();
    this.sender = new CastAudioSender({ host: this.device.host, port: answer.udpPort, ...session });
    await this.sender.start(stream);
    return { ready: true, delayMs: Date.now() - t0, mode: 'Echtzeit' };
  }

  // 'playing' | 'waiting' (puffert) | 'stopped'. Cast meldet Änderungen von selbst.
  async playState() {
    if (this.sender) return this.sender.done ? 'stopped' : 'playing';
    return this.mediaState || 'waiting';
  }

  async restore() {
    const warnings = [];
    const c = this.client;
    if (this.sender?.stats) log.info(`${this.device.name}: ${this.sender.summary()}`);
    this.sender?.close();
    if (!c) return warnings;
    try {
      if (this.sessionId) await c.stopApp(this.sessionId);
    } catch (err) {
      warnings.push(`Stop: ${err.message}`);
    }
    try {
      if (this.snap?.level != null) await c.setVolume({ level: this.snap.level });
      if (this.snap?.muted) await c.setVolume({ muted: true });
    } catch (err) {
      warnings.push(`Lautstärke: ${err.message}`);
    }
    if (this.snap?.app && this.snap.app.appId !== DEFAULT_MEDIA_RECEIVER) {
      warnings.push(`Vorherige Wiedergabe (${this.snap.app.name}) wurde beendet. Cast erlaubt keine Fortsetzung durch Dritte.`);
    }
    c.close();
    this.client = null;
    return warnings;
  }

  dispose() {
    this.sender?.close();
    this.client?.close();
    this.client = null;
  }
}
