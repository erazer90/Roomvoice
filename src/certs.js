// Lokale Zertifizierungsstelle für HTTPS im Heimnetz.
// Browser geben das Mikrofon nur in einem sicheren Kontext (HTTPS) frei.
// Die CA ist per Name Constraint auf private Adressen und Heimnetz-Domains beschränkt.
// Selbst wenn der CA-Schlüssel abhandenkommt, lassen sich damit keine Zertifikate für öffentliche Websites ausstellen.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { logger } from './log.js';

const log = logger('certs');

const PRIVATE_NETS = ['IP:10.0.0.0/255.0.0.0', 'IP:172.16.0.0/255.240.0.0', 'IP:192.168.0.0/255.255.0.0', 'IP:127.0.0.0/255.0.0.0'];
const HOME_DOMAINS = ['local', 'lan', 'home', 'home.arpa', 'internal', 'fritz.box', 'localhost'];

const isIp = (h) => /^\d+\.\d+\.\d+\.\d+$/.test(h);

function openssl(args, cwd) {
  execFileSync('openssl', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
}

export function ensureCertificates({ dataDir, ips, hosts }) {
  const dir = path.resolve(dataDir, 'tls');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const f = (n) => path.join(dir, n);

  const names = [...new Set(['localhost', os.hostname(), ...hosts].filter(Boolean))];
  const allIps = [...new Set(['127.0.0.1', ...ips.filter(isIp)])];

  if (!fs.existsSync(f('ca.crt')) || !fs.existsSync(f('ca.key'))) {
    const dnsPermitted = [...new Set([...HOME_DOMAINS, ...names])].map((d) => `DNS:${d}`);
    const permitted = [...PRIVATE_NETS, ...dnsPermitted].join(',');
    fs.writeFileSync(
      f('ca.cnf'),
      [
        '[req]', 'distinguished_name=dn', 'x509_extensions=v3_ca', 'prompt=no',
        '[dn]', 'CN=Roomvoice Heimnetz-CA', 'O=Roomvoice',
        '[v3_ca]',
        'basicConstraints=critical,CA:TRUE,pathlen:0',
        'keyUsage=critical,keyCertSign,cRLSign',
        'subjectKeyIdentifier=hash',
        `nameConstraints=critical,permitted;${permitted.split(',').join(',permitted;')}`,
      ].join('\n'),
    );
    openssl(['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', 'ca.key', '-out', 'ca.crt', '-days', '3650', '-config', 'ca.cnf'], dir);
    fs.chmodSync(f('ca.key'), 0o600);
    fs.rmSync(f('server.crt'), { force: true });
    log.info('Neue Heimnetz-CA erstellt:', f('ca.crt'));
  }

  // Serverzertifikat neu ausstellen, wenn sich IPs/Namen ändern oder es bald abläuft.
  const san = [...allIps.map((i) => `IP:${i}`), ...names.map((n) => `DNS:${n}`)].join(',');
  const sanFile = f('server.san');
  const stale = !fs.existsSync(f('server.crt')) || !fs.existsSync(sanFile) || fs.readFileSync(sanFile, 'utf8') !== san || expiresSoon(f('server.crt'));
  if (stale) {
    fs.writeFileSync(
      f('server.ext'),
      [`subjectAltName=${san}`, 'basicConstraints=CA:FALSE', 'keyUsage=critical,digitalSignature', 'extendedKeyUsage=serverAuth'].join('\n'),
    );
    openssl(['req', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', 'server.key', '-out', 'server.csr', '-subj', '/CN=roomvoice'], dir);
    // Apple akzeptiert maximal 825 Tage Laufzeit.
    openssl(['x509', '-req', '-in', 'server.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 'server.crt', '-days', '397', '-sha256', '-extfile', 'server.ext'], dir);
    fs.chmodSync(f('server.key'), 0o600);
    fs.writeFileSync(sanFile, san);
    fs.rmSync(f('server.csr'), { force: true });
    log.info('Serverzertifikat ausgestellt für', san);
  }

  return { cert: fs.readFileSync(f('server.crt')), key: fs.readFileSync(f('server.key')), caPath: f('ca.crt') };
}

function expiresSoon(certPath) {
  try {
    execFileSync('openssl', ['x509', '-checkend', String(30 * 86400), '-noout', '-in', certPath], { stdio: 'ignore' });
    return false;
  } catch {
    return true;
  }
}
