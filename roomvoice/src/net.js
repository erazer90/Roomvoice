import os from 'node:os';
import dgram from 'node:dgram';

const isPrivate = (ip) =>
  /^10\./.test(ip) || /^192\.168\./.test(ip) || /^172\.(1[6-9]|2\d|3[01])\./.test(ip);

// Alle IPv4-Adressen des Hosts, private zuerst.
export function localIPv4s() {
  const ips = [];
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family === 'IPv4' && !a.internal) ips.push(a.address);
    }
  }
  return ips.sort((a, b) => Number(isPrivate(b)) - Number(isPrivate(a)));
}

export function primaryIPv4(preferred) {
  if (preferred) return preferred;
  return localIPv4s()[0] || '127.0.0.1';
}

// Adresse eines Sockets ohne IPv6-Mapping-Präfix.
export const normalizeIp = (ip = '') => ip.replace(/^::ffff:/, '');

// Eigene Adresse aus Sicht eines Lautsprechers. Fragt die Routingtabelle, es wird nichts gesendet.
// Nötig bei mehreren Netzwerkkarten (LAN, WLAN, Docker, Tailscale).
export function localIpFor(host) {
  return new Promise((resolve) => {
    const sock = dgram.createSocket('udp4');
    const done = (ip) => {
      sock.close();
      resolve(ip);
    };
    sock.once('error', () => done(primaryIPv4()));
    sock.connect(9, host, () => done(sock.address().address));
  });
}
