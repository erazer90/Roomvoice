// Geräteverzeichnis: Sonos und Cast zusammen, mit periodischer Neuerkennung.
import { EventEmitter } from 'node:events';
import { discoverSonos } from './sonos/discovery.js';
import { discoverCast } from './cast/discovery.js';
import { logger } from './log.js';

const log = logger('devices');

export class DeviceRegistry extends EventEmitter {
  constructor(cfg) {
    super();
    this.cfg = cfg;
    this.devices = [];
    this.scanning = null;
    this.lastScan = 0;
  }

  refresh() {
    if (this.scanning) return this.scanning;
    const opts = { timeoutMs: this.cfg.discoveryTimeoutMs, enabled: this.cfg.discovery };
    this.scanning = Promise.allSettled([
      discoverSonos({ ...opts, staticHosts: this.cfg.sonosHosts }),
      discoverCast({ ...opts, staticHosts: this.cfg.castHosts }),
    ])
      .then(([sonos, cast]) => {
        const list = [];
        if (sonos.status === 'fulfilled') list.push(...sonos.value);
        else log.warn('Sonos-Erkennung fehlgeschlagen:', sonos.reason?.message);
        if (cast.status === 'fulfilled') list.push(...cast.value);
        else log.warn('Cast-Erkennung fehlgeschlagen:', cast.reason?.message);
        list.sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name, 'de'));
        this.devices = list;
        this.lastScan = Date.now();
        log.info(`${list.filter((d) => d.kind === 'sonos').length} Sonos, ${list.filter((d) => d.kind === 'cast').length} Cast gefunden`);
        this.emit('update', list);
        return list;
      })
      .finally(() => {
        this.scanning = null;
      });
    return this.scanning;
  }

  list() {
    return this.devices;
  }

  get(id) {
    return this.devices.find((d) => d.id === id);
  }

  autoRefresh(intervalMs, isBusy) {
    this.timer = setInterval(() => {
      if (!isBusy()) this.refresh().catch(() => {});
    }, intervalMs);
    this.timer.unref();
  }
}
