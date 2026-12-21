// Cast-Erkennung per mDNS (_googlecast._tcp.local). Findet Lautsprecher und Lautsprechergruppen.
import mdns from 'multicast-dns';
import { logger } from '../log.js';

const log = logger('cast-discovery');
const SERVICE = '_googlecast._tcp.local';

const txtToObj = (data) => {
  const out = {};
  for (const b of [].concat(data || [])) {
    const s = Buffer.isBuffer(b) ? b.toString() : String(b);
    const i = s.indexOf('=');
    if (i > 0) out[s.slice(0, i)] = s.slice(i + 1);
  }
  return out;
};

// Wertet gesammelte mDNS-Records aus (separat testbar).
export function resolveRecords(records) {
  const ptr = new Set();
  const srv = new Map();
  const txt = new Map();
  const a = new Map();
  for (const r of records) {
    if (r.type === 'PTR' && r.name === SERVICE) ptr.add(r.data);
    else if (r.type === 'SRV') srv.set(r.name, r.data);
    else if (r.type === 'TXT') txt.set(r.name, txtToObj(r.data));
    else if (r.type === 'A') a.set(r.name, r.data);
  }
  const devices = [];
  for (const inst of ptr) {
    const s = srv.get(inst);
    const t = txt.get(inst) || {};
    if (!s) continue;
    const host = a.get(s.target);
    if (!host) continue;
    const isGroup = t.md === 'Google Cast Group';
    devices.push({
      id: `cast:${t.id || inst}`,
      kind: 'cast',
      name: t.fn || inst.replace(`.${SERVICE}`, ''),
      model: t.md || '',
      host,
      port: s.port || 8009,
      isGroup,
      // Bit 0 der Fähigkeiten = Bildausgabe (TV, Shield, Nest Hub).
      isVideo: (Number(t.ca) & 1) === 1,
    });
  }
  return devices;
}

export function discoverCast({ timeoutMs = 3000, staticHosts = [], enabled = true } = {}) {
  const statics = staticHosts.map((entry, i) => {
    const [name, addr] = entry.includes('=') ? entry.split('=') : [null, entry];
    const [host, port] = addr.split(':');
    return { id: `cast:static:${host}:${port || 8009}`, kind: 'cast', name: name || `Cast ${host}`, host, port: Number(port || 8009), isGroup: false, model: '' };
  });
  if (!enabled) return Promise.resolve(statics);

  return new Promise((resolve) => {
    const records = [];
    let m;
    try {
      m = mdns();
    } catch (err) {
      log.warn('mDNS nicht verfügbar:', err.message);
      return resolve(statics);
    }
    m.on('response', (res) => records.push(...res.answers, ...res.additionals));
    m.on('error', (err) => log.warn('mDNS-Fehler:', err.message));
    const query = () => m.query({ questions: [{ name: SERVICE, type: 'PTR' }] });
    query();
    const t1 = setTimeout(query, 500);
    const t2 = setTimeout(query, 1500);
    setTimeout(() => {
      clearTimeout(t1);
      clearTimeout(t2);
      m.destroy();
      const found = resolveRecords(records);
      const hosts = new Set(found.map((d) => `${d.host}:${d.port}`));
      resolve([...found, ...statics.filter((s) => !hosts.has(`${s.host}:${s.port}`))]);
    }, timeoutMs);
  });
}
