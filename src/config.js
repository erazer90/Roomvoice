// Zentrale Konfiguration. Alles über Umgebungsvariablen steuerbar.
const env = process.env;

const num = (v, d) => (v === undefined || v === '' ? d : Number(v));
const list = (v) => (v ? v.split(',').map((s) => s.trim()).filter(Boolean) : []);

export const config = {
  // UI (HTTPS, nötig für Mikrofonzugriff im Browser). 0 = UI über HTTP ausliefern (z. B. hinter eigenem TLS-Proxy).
  httpsPort: num(env.HTTPS_PORT, 8443),
  // Audio-Stream für die Lautsprecher (Sonos und Cast holen per HTTP).
  httpPort: num(env.HTTP_PORT, 8080),
  // IP, unter der die Lautsprecher diesen Server erreichen. Leer = automatisch.
  advertiseIp: env.ADVERTISE_IP || '',
  // Zusätzliche Hostnamen für das TLS-Zertifikat, z. B. "nas.fritz.box,roomvoice.local".
  publicHosts: list(env.PUBLIC_HOSTS),
  dataDir: env.DATA_DIR || './data',
  tlsCert: env.TLS_CERT || '',
  tlsKey: env.TLS_KEY || '',
  // Optionale PIN, damit nicht jeder im WLAN durchsagen kann.
  accessPin: env.ACCESS_PIN || '',

  discovery: env.DISCOVERY !== 'off',
  discoveryTimeoutMs: num(env.DISCOVERY_TIMEOUT_MS, 3000),
  // Statische Geräte, falls Multicast nicht durchkommt. Format: "192.168.1.20" oder "Name=192.168.1.20:8009".
  sonosHosts: list(env.SONOS_HOSTS),
  castHosts: list(env.CAST_HOSTS),

  // Durchsage-Lautstärke 0–100, wenn der Client keine schickt.
  announceVolume: num(env.ANNOUNCE_VOLUME, 45),
  bitrateKbps: num(env.BITRATE_KBPS, 96),
  // Gong vor der Durchsage.
  chime: env.CHIME !== 'off',
  // Wie lange maximal auf die Lautsprecher gewartet wird, bevor "live" geht.
  connectTimeoutMs: num(env.CONNECT_TIMEOUT_MS, 5000),
  // Nach dem Loslassen: so lange spielen die Lautsprecher ihren Puffer leer, dann wird der vorherige Zustand wiederhergestellt.
  tailMs: num(env.TAIL_MS, 3500),
  // Audio, das ein spät verbindender Lautsprecher rückwirkend bekommt.
  backlogMs: num(env.BACKLOG_MS, 500),
  // Sicherheitsabschaltung einer Durchsage.
  maxSessionMs: num(env.MAX_SESSION_MS, 180000),
  ffmpegPath: env.FFMPEG_PATH || 'ffmpeg',
  logLevel: env.LOG_LEVEL || 'info',
};

// Interne Audioparameter: Browser liefert 48 kHz mono PCM16.
export const AUDIO = { sampleRate: 48000, channels: 1, frameMs: 20 };
