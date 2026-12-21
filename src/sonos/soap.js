// Minimaler UPnP/SOAP-Client für Sonos (Port 1400). Kein Cloud-Umweg.
export const SERVICES = {
  AVTransport: { path: '/MediaRenderer/AVTransport/Control', urn: 'urn:schemas-upnp-org:service:AVTransport:1' },
  RenderingControl: { path: '/MediaRenderer/RenderingControl/Control', urn: 'urn:schemas-upnp-org:service:RenderingControl:1' },
  ZoneGroupTopology: { path: '/ZoneGroupTopology/Control', urn: 'urn:schemas-upnp-org:service:ZoneGroupTopology:1' },
};

export const xmlEscape = (s) =>
  String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');

export const xmlUnescape = (s) =>
  String(s)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&amp;/g, '&');

export function buildEnvelope(urn, action, args = {}) {
  const body = Object.entries(args)
    .map(([k, v]) => `<${k}>${xmlEscape(v)}</${k}>`)
    .join('');
  return (
    '<?xml version="1.0" encoding="utf-8"?>' +
    '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">' +
    `<s:Body><u:${action} xmlns:u="${urn}">${body}</u:${action}></s:Body></s:Envelope>`
  );
}

// Liest einfache Rückgabewerte <Name>wert</Name> aus der Antwort.
export function parseResponse(xml) {
  const m = xml.match(/<(?:\w+:)?Body>([\s\S]*)<\/(?:\w+:)?Body>/);
  const body = m ? m[1] : xml;
  const out = {};
  const re = /<(\w+)>([\s\S]*?)<\/\1>/g;
  const inner = body.replace(/^\s*<[^>]+>/, '').replace(/<\/[^>]+>\s*$/, '');
  let r;
  while ((r = re.exec(inner))) out[r[1]] = xmlUnescape(r[2]);
  return out;
}

export class SonosError extends Error {
  constructor(message, { code, status, hint } = {}) {
    super(message);
    this.code = code;
    this.status = status;
    this.hint = hint;
  }
}

const UPNP_HINT = 'Sonos erreichbar und UPnP aktiv? (S2-App: Konto > Datenschutz & Sicherheit > UPnP)';

export async function soap(host, service, action, args = {}, { timeoutMs = 5000 } = {}) {
  const svc = SERVICES[service];
  const base = host.includes(':') ? host : `${host}:1400`;
  let res;
  try {
    res = await fetch(`http://${base}${svc.path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'text/xml; charset="utf-8"',
        SOAPACTION: `"${svc.urn}#${action}"`,
      },
      body: buildEnvelope(svc.urn, action, args),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new SonosError(`${action} an ${host}: ${err.cause?.code || err.name || err.message}`, { hint: UPNP_HINT });
  }
  const text = await res.text();
  if (!res.ok) {
    const code = text.match(/<errorCode>(\d+)<\/errorCode>/)?.[1];
    throw new SonosError(`${action} an ${host}: HTTP ${res.status}${code ? ` UPnP-Fehler ${code}` : ''}`, {
      code,
      status: res.status,
      hint: res.status === 403 || res.status === 404 ? UPNP_HINT : undefined,
    });
  }
  return parseResponse(text);
}
