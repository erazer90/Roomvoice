// Zentrale Konfiguration. Alles über Umgebungsvariablen steuerbar.
import fs from 'node:fs';

const env = process.env;

// Als Home-Assistant-App: Optionen aus der Oberfläche liegen in /data/options.json.
const isHaApp = !!env.SUPERVISOR_TOKEN;
let opts = {};
if (isHaApp) {
  try {
    opts = JSON.parse(fs.readFileSync('/data/options.json', 'utf8'));
  } catch {}
}

const num = (v, d) => (v === undefined || v === '' ? d : Number(v));
const list = (v) => (v ? v.split(',').map((s) => s.trim()).filter(Boolean) : []);

export const config = {
  // UI (HTTPS, nötig für Mikrofonzugriff im Browser). 0 = UI über HTTP ausliefern (z. B. hinter eigenem TLS-Proxy).
  // -1 = kein Direktzugriff. In Home Assistant ist er nur mit gesetzter PIN aktiv, sonst läuft alles über Ingress.
  httpsPort: num(env.HTTPS_PORT, isHaApp ? (opts.access_pin ? 18443 : -1) : 8443),
  isHaApp,
  // Ingress-Port wird in Home Assistant beim Start vom Supervisor erfragt. null = kein Ingress.
  ingressPort: null,
  // Laut HA-Vorgabe darf nur der Supervisor den Ingress-Port ansprechen. Er prüft die Anmeldung.
  ingressAllow: '172.30.32.2',
  // Audio-Stream für die Lautsprecher (Sonos und Cast holen per HTTP).
  httpPort: num(env.HTTP_PORT, isHaApp ? 18080 : 8080),
  // IP, unter der die Lautsprecher diesen Server erreichen. Leer = automatisch.
  advertiseIp: env.ADVERTISE_IP || '',
  // Zusätzliche Hostnamen für das TLS-Zertifikat, z. B. "nas.fritz.box,roomvoice.local".
  publicHosts: list(env.PUBLIC_HOSTS),
  dataDir: env.DATA_DIR || './data',
  tlsCert: env.TLS_CERT || '',
  tlsKey: env.TLS_KEY || '',
  // Optionale PIN, damit nicht jeder im WLAN durchsagen kann.
  accessPin: env.ACCESS_PIN || opts.access_pin || '',

  discovery: env.DISCOVERY !== 'off',
  discoveryTimeoutMs: num(env.DISCOVERY_TIMEOUT_MS, 3000),
  // Statische Geräte, falls Multicast nicht durchkommt. Format: "192.168.1.20" oder "Name=192.168.1.20:8009".
  sonosHosts: opts.sonos_hosts || list(env.SONOS_HOSTS),
  castHosts: opts.cast_hosts || list(env.CAST_HOSTS),

  // Durchsage-Lautstärke 0–100, wenn der Client keine schickt.
  announceVolume: num(env.ANNOUNCE_VOLUME, opts.announce_volume ?? 45),
  // Lautsprecher warten auf eine feste Datenmenge, bevor sie spielen. Hohe Bitrate = Puffer schneller voll = weniger Verzögerung.
  bitrateKbps: num(env.BITRATE_KBPS, 320),
  // Schnelle Wege: Sonos als WAV, Cast über das Echtzeitprotokoll. Klappt das nicht, geht es automatisch per MP3 weiter.
  fast: env.FAST !== 'off',
  // So viel Reserve hält ein Cast-Lautsprecher gegen WLAN-Aussetzer vor.
  castDelayMs: num(env.CAST_DELAY_MS, 200),
  // So lange darf der schnelle Weg brauchen, bis der Lautsprecher spielt.
  fastTimeoutMs: num(env.FAST_TIMEOUT_MS, 3000),
  // Gong vor der Durchsage.
  chime: env.CHIME !== 'off' && opts.chime !== false,
  // Wie lange maximal auf die Lautsprecher gewartet wird, bevor "live" geht.
  connectTimeoutMs: num(env.CONNECT_TIMEOUT_MS, 5000),
  // Nach dem Loslassen wird gewartet, bis der gemessene Puffer des Lautsprechers leer gespielt ist, plus diese Reserve.
  tailMs: num(env.TAIL_MS, 1500),
  // So lange darf ein Lautsprecher nach dem Loslassen brauchen, um überhaupt anzufangen.
  startGraceMs: num(env.START_GRACE_MS, 10000),
  // Audio, das ein spät verbindender Lautsprecher rückwirkend bekommt.
  backlogMs: num(env.BACKLOG_MS, 500),
  // Sicherheitsabschaltung einer Durchsage.
  maxSessionMs: num(env.MAX_SESSION_MS, 180000),
  ffmpegPath: env.FFMPEG_PATH || 'ffmpeg',
  logLevel: env.LOG_LEVEL || 'info',
};

// Interne Audioparameter: Browser liefert 48 kHz mono PCM16.
export const AUDIO = { sampleRate: 48000, channels: 1, frameMs: 20 };
