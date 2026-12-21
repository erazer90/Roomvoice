// Ablauf einer Durchsage:
//   connecting -> (chime) -> live -> ending -> idle
// connecting: Zustand der Lautsprecher sichern, Stream starten, warten bis alle Lautsprecher den Stream abholen.
// chime:      Gong läuft, Mikrofon noch stumm.
// live:       Mikrofon geht durch.
// ending:     Taste losgelassen, Lautsprecher spielen ihren Puffer leer, danach Wiederherstellung.
import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';
import { AudioStream } from './audio.js';
import { SonosPlayer } from './sonos/player.js';
import { CastPlayer } from './cast/client.js';
import { logger } from './log.js';

const log = logger('announcer');

export class Announcer extends EventEmitter {
  constructor({ registry, streamBaseFor, cfg, makePlayer }) {
    super();
    this.registry = registry;
    this.streamBaseFor = streamBaseFor; // Gerät -> z. B. http://192.168.1.5:8080
    this.cfg = cfg;
    this.makePlayer = makePlayer || ((d) => (d.kind === 'sonos' ? new SonosPlayer(d) : new CastPlayer(d)));
    this.session = null;
  }

  get busy() {
    return !!this.session;
  }

  stream(id) {
    return this.session?.stream.id === id ? this.session.stream : null;
  }

  publicState() {
    const s = this.session;
    if (!s) return { state: 'idle', devices: [] };
    return {
      state: s.state,
      owner: s.owner,
      message: s.message,
      startedAt: s.startedAt,
      devices: s.targets.map((t) => ({ id: t.device.id, name: t.device.name, kind: t.device.kind, status: t.status, error: t.error, warnings: t.warnings })),
    };
  }

  #emit() {
    this.emit('update', this.publicState());
  }

  async start({ targetIds, volume, owner }) {
    if (this.session) throw Object.assign(new Error('Es läuft bereits eine Durchsage.'), { code: 'BUSY' });
    const devices = [...new Set(targetIds)].map((id) => this.registry.get(id)).filter(Boolean);
    if (!devices.length) throw Object.assign(new Error('Keine gültigen Lautsprecher ausgewählt.'), { code: 'NO_TARGETS' });
    const vol = Number.isFinite(Number(volume)) ? Number(volume) : this.cfg.announceVolume;

    const id = randomBytes(8).toString('hex');
    const stream = new AudioStream({ id, bitrateKbps: this.cfg.bitrateKbps, backlogMs: this.cfg.backlogMs }).start();
    const s = {
      id,
      owner,
      stream,
      state: 'connecting',
      startedAt: Date.now(),
      targets: devices.map((device) => ({ device, player: this.makePlayer(device), status: 'prepare' })),
    };
    this.session = s;
    this.#emit();
    log.info(`Durchsage ${id} an ${devices.map((d) => d.name).join(', ')}`);

    stream.on('error', (err) => this.#abort(s, `Audio-Encoder: ${err.message}`));
    stream.on('listener', (ip) => {
      let changed = false;
      for (const t of s.targets) {
        // Sonos holt den Stream oft schon, bevor der Play-Aufruf zurückkommt.
        if (t.device.host === ip && (t.status === 'playing' || t.status === 'prepare')) {
          t.status = 'connected';
          changed = true;
        }
      }
      if (changed) this.#emit();
      this.#checkReady(s);
    });

    s.maxTimer = setTimeout(() => this.stop(owner, 'Maximale Dauer erreicht'), this.cfg.maxSessionMs);
    s.connectTimer = setTimeout(() => this.#goLive(s), this.cfg.connectTimeoutMs);

    await Promise.all(
      s.targets.map(async (t) => {
        try {
          await t.player.snapshot();
          t.snapshotted = true;
          if (s.state === 'ending' || this.session !== s) return;
          await t.player.play(`${await this.streamBaseFor(t.device)}/stream/${id}.mp3`, vol);
          if (t.status === 'prepare') t.status = 'playing';
        } catch (err) {
          t.status = 'error';
          t.error = err.hint ? `${err.message}. ${err.hint}` : err.message;
          log.warn(`${t.device.name}: ${t.error}`);
        }
        this.#emit();
      }),
    );

    if (this.session !== s) return;
    if (s.targets.every((t) => t.status === 'error')) {
      this.#abort(s, 'Kein Lautsprecher erreichbar.');
      return;
    }
    this.#checkReady(s);
  }

  #checkReady(s) {
    if (s.state !== 'connecting') return;
    const pending = s.targets.filter((t) => t.status === 'prepare' || t.status === 'playing');
    if (pending.length === 0 && s.targets.some((t) => t.status === 'connected')) this.#goLive(s);
  }

  #goLive(s) {
    if (this.session !== s || s.state !== 'connecting') return;
    clearTimeout(s.connectTimer);
    if (!s.targets.some((t) => t.status === 'connected')) {
      s.message = 'Lautsprecher haben den Stream noch nicht abgeholt. Sprich trotzdem.';
    }
    if (this.cfg.chime) {
      s.state = 'chime';
      s.stream.once('chimeDone', () => {
        if (this.session !== s || s.state !== 'chime') return;
        s.state = 'live';
        s.stream.goLive();
        this.#emit();
      });
      s.stream.playChime();
    } else {
      s.state = 'live';
      s.stream.goLive();
    }
    this.#emit();
  }

  pushMic(owner, buf) {
    const s = this.session;
    if (s && s.owner === owner && s.state === 'live') s.stream.pushMic(buf);
  }

  stop(owner, reason) {
    const s = this.session;
    if (!s || (owner && s.owner !== owner) || s.state === 'ending') return;
    clearTimeout(s.connectTimer);
    clearTimeout(s.maxTimer);
    s.state = 'ending';
    if (reason) s.message = reason;
    s.stream.finish();
    this.#emit();
    setTimeout(() => this.#restore(s), this.cfg.tailMs);
  }

  #abort(s, message) {
    if (this.session !== s) return;
    s.message = message;
    s.state = 'ending';
    clearTimeout(s.connectTimer);
    clearTimeout(s.maxTimer);
    s.stream.kill();
    this.#emit();
    this.#restore(s);
  }

  async #restore(s) {
    await Promise.all(
      s.targets.map(async (t) => {
        if (!t.snapshotted) {
          t.player.dispose?.();
          return;
        }
        try {
          t.warnings = await t.player.restore();
          if (t.status !== 'error') t.status = 'restored';
        } catch (err) {
          t.warnings = [err.message];
        }
      }),
    );
    s.stream.kill();
    const summary = this.publicState();
    summary.state = 'done';
    log.info(`Durchsage ${s.id} beendet`);
    if (this.session === s) this.session = null;
    this.emit('update', summary);
    this.#emit();
  }
}
