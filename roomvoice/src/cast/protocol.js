// Google-Cast-v2-Rahmenprotokoll: 4 Byte Länge (Big Endian) + Protobuf "CastMessage".
// Das Protobuf ist klein genug, um es ohne Bibliothek zu kodieren.
//   1 protocol_version (enum, 0 = CASTV2_1_0)
//   2 source_id (string)   3 destination_id (string)   4 namespace (string)
//   5 payload_type (enum, 0 = STRING, 1 = BINARY)   6 payload_utf8 (string)   7 payload_binary (bytes)

function varint(n) {
  const out = [];
  while (n > 0x7f) {
    out.push((n & 0x7f) | 0x80);
    n >>>= 7;
  }
  out.push(n);
  return Buffer.from(out);
}

function readVarint(buf, pos) {
  let result = 0;
  let shift = 0;
  for (;;) {
    if (pos >= buf.length) throw new Error('Varint abgeschnitten');
    const b = buf[pos++];
    result += (b & 0x7f) * 2 ** shift;
    if (!(b & 0x80)) return [result, pos];
    shift += 7;
  }
}

const field = (no, wire) => varint((no << 3) | wire);
const str = (no, s) => {
  const b = Buffer.from(s, 'utf8');
  return Buffer.concat([field(no, 2), varint(b.length), b]);
};

export function encodeMessage({ sourceId, destinationId, namespace, payload }) {
  const data = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const body = Buffer.concat([
    field(1, 0), varint(0),
    str(2, sourceId),
    str(3, destinationId),
    str(4, namespace),
    field(5, 0), varint(0),
    str(6, data),
  ]);
  const len = Buffer.alloc(4);
  len.writeUInt32BE(body.length);
  return Buffer.concat([len, body]);
}

export function decodeMessage(body) {
  const msg = {};
  let pos = 0;
  while (pos < body.length) {
    let key;
    [key, pos] = readVarint(body, pos);
    const no = Math.floor(key / 8);
    const wire = key & 7;
    if (wire === 0) {
      let v;
      [v, pos] = readVarint(body, pos);
      if (no === 1) msg.protocolVersion = v;
      if (no === 5) msg.payloadType = v;
    } else if (wire === 2) {
      let len;
      [len, pos] = readVarint(body, pos);
      const bytes = body.subarray(pos, pos + len);
      pos += len;
      if (no === 2) msg.sourceId = bytes.toString('utf8');
      else if (no === 3) msg.destinationId = bytes.toString('utf8');
      else if (no === 4) msg.namespace = bytes.toString('utf8');
      else if (no === 6) msg.payloadUtf8 = bytes.toString('utf8');
      else if (no === 7) msg.payloadBinary = Buffer.from(bytes);
    } else {
      throw new Error(`Unbekannter Wire-Typ ${wire}`);
    }
  }
  if (msg.payloadUtf8 !== undefined) {
    try {
      msg.data = JSON.parse(msg.payloadUtf8);
    } catch {
      msg.data = null;
    }
  }
  return msg;
}

// Zerlegt einen TCP-Datenstrom in einzelne Nachrichten.
export class FrameReader {
  constructor(onMessage) {
    this.buf = Buffer.alloc(0);
    this.onMessage = onMessage;
  }

  push(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    while (this.buf.length >= 4) {
      const len = this.buf.readUInt32BE(0);
      if (len > 64 * 1024) throw new Error('Cast-Nachricht zu groß');
      if (this.buf.length < 4 + len) break;
      const body = this.buf.subarray(4, 4 + len);
      this.buf = this.buf.subarray(4 + len);
      this.onMessage(decodeMessage(body));
    }
  }
}

export const NS = {
  connection: 'urn:x-cast:com.google.cast.tp.connection',
  heartbeat: 'urn:x-cast:com.google.cast.tp.heartbeat',
  receiver: 'urn:x-cast:com.google.cast.receiver',
  media: 'urn:x-cast:com.google.cast.media',
  webrtc: 'urn:x-cast:com.google.cast.webrtc',
};

export const DEFAULT_MEDIA_RECEIVER = 'CC1AD845';
// Empfänger für Echtzeit-Audio (Cast Streaming), auf reinen Lautsprechern vorinstalliert.
export const AUDIO_STREAMING_RECEIVER = '85CDB22F';
