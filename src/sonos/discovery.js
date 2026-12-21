// Sonos-Erkennung: SSDP-Suche, danach die vollständige Topologie von einem Player abfragen.
import dgram from 'node:dgram';
import { soap, xmlUnescape } from './soap.js';
import { logger } from '../log.js';

const log = logger('sonos-discovery');

export function ssdpSearch({ timeoutMs = 3000, st = 'urn:schemas-upnp-org:device:ZonePlayer:1' } = {}) {
  return new Promise((resolve) => {
    const hosts = new Set();
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    const msg = Buffer.from(
      ['M-SEARCH * HTTP/1.1', 'HOST: 239.255.255.250:1900', 'MAN: "ssdp:discover"', 'MX: 1', `ST: ${st}`, '', ''].join('\r\n'),
    );
    sock.on('message', (buf, rinfo) => {
      const text = buf.toString();
      if (!/sonos/i.test(text) && !text.includes('ZonePlayer')) return;
      const loc = text.match(/^LOCATION:\s*(\S+)/im)?.[1];
      const host = loc ? new URL(loc).hostname : rinfo.address;
      hosts.add(host);
    });
    sock.on('error', (err) => {
      log.warn('SSDP-Fehler:', err.message);
      finish();
    });
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      try {
        sock.close();
      } catch {}
      resolve([...hosts]);
    };
    sock.bind(0, () => {
      const send = () => sock.send(msg, 1900, '239.255.255.250', () => {});
      send();
      setTimeout(send, 400);
      setTimeout(send, 1200);
    });
    setTimeout(finish, timeoutMs);
  });
}

const attrs = (s) => Object.fromEntries([...s.matchAll(/(\w+)="([^"]*)"/g)].map((m) => [m[1], xmlUnescape(m[2])]));

// Zerlegt die ZoneGroupState-Antwort in sichtbare Player mit Gruppeninfo.
export function parseZoneGroupState(xml) {
  const doc = xml.includes('&lt;') ? xmlUnescape(xml) : xml;
  const players = [];
  for (const g of doc.matchAll(/<ZoneGroup\s([^>]*)>([\s\S]*?)<\/ZoneGroup>/g)) {
    const group = attrs(g[1]);
    for (const m of g[2].matchAll(/<ZoneGroupMember\s([^>]*?)\/?>/g)) {
      const a = attrs(m[1]);
      if (a.Invisible === '1' || !a.Location) continue;
      const url = new URL(a.Location);
      players.push({
        id: `sonos:${a.UUID}`,
        uuid: a.UUID,
        kind: 'sonos',
        name: a.ZoneName,
        host: url.hostname,
        port: Number(url.port || 1400),
        coordinator: group.Coordinator === a.UUID,
        groupId: group.ID,
      });
    }
  }
  return players;
}

export async function discoverSonos({ timeoutMs = 3000, staticHosts = [], enabled = true } = {}) {
  const seeds = new Set(staticHosts.map((h) => h.split('=').pop().split(':')[0]));
  if (enabled) for (const h of await ssdpSearch({ timeoutMs })) seeds.add(h);
  const byId = new Map();
  for (const host of seeds) {
    try {
      const res = await soap(host, 'ZoneGroupTopology', 'GetZoneGroupState', {});
      for (const p of parseZoneGroupState(res.ZoneGroupState || '')) byId.set(p.id, p);
      if (byId.size) break; // Eine Topologie-Antwort enthält das ganze System.
    } catch (err) {
      log.warn(`Topologie von ${host} nicht lesbar: ${err.message}${err.hint ? ` (${err.hint})` : ''}`);
    }
  }
  // Mehrere Sonos-Haushalte: übrige Seeds abfragen, die noch nicht abgedeckt sind.
  for (const host of seeds) {
    if ([...byId.values()].some((p) => p.host === host)) continue;
    try {
      const res = await soap(host, 'ZoneGroupTopology', 'GetZoneGroupState', {});
      for (const p of parseZoneGroupState(res.ZoneGroupState || '')) byId.set(p.id, p);
    } catch {}
  }
  // Fallback für ältere Firmware (S1) ohne GetZoneGroupState: Gerätebeschreibung jedes Players lesen.
  if (!byId.size && seeds.size) {
    log.warn('Topologie nicht verfügbar, lese Gerätebeschreibungen (Gruppeninfo fehlt dann).');
    for (const p of await describeAll([...seeds])) byId.set(p.id, p);
  }
  const players = [...byId.values()];
  // Gruppenhinweis für die UI.
  for (const p of players) {
    const members = players.filter((o) => o.groupId === p.groupId && o.id !== p.id);
    p.groupMembers = members.map((m) => m.name);
  }
  return players;
}

// Liest roomName/UDN aus device_description.xml (gibt es auf S1 und S2).
export function parseDeviceDescription(xml, host) {
  const tag = (t) => xml.match(new RegExp(`<${t}>([^<]*)</${t}>`))?.[1];
  const udn = tag('UDN')?.replace(/^uuid:/, '');
  const room = tag('roomName');
  if (!udn || !room) return null;
  return {
    id: `sonos:${udn}`,
    uuid: udn,
    kind: 'sonos',
    name: xmlUnescape(room),
    model: xmlUnescape(tag('modelName') || tag('displayName') || ''),
    host,
    port: 1400,
    coordinator: true,
    groupId: udn,
  };
}

async function describeAll(hosts) {
  const found = [];
  await Promise.all(
    hosts.map(async (host) => {
      try {
        const res = await fetch(`http://${host}:1400/xml/device_description.xml`, { signal: AbortSignal.timeout(3000) });
        const p = parseDeviceDescription(await res.text(), host);
        if (p) found.push(p);
      } catch {}
    }),
  );
  // Pro Raum nur ein Eintrag. Subwoofer und Surrounds können keine Durchsage annehmen.
  const byRoom = new Map();
  for (const p of found.sort((a, b) => Number(/sub/i.test(a.model)) - Number(/sub/i.test(b.model)))) {
    if (!byRoom.has(p.name)) byRoom.set(p.name, p);
  }
  return [...byRoom.values()];
}
