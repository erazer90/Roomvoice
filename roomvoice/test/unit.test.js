import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encodeMessage, decodeMessage, FrameReader, NS } from '../src/cast/protocol.js';
import { buildEnvelope, parseResponse, xmlEscape } from '../src/sonos/soap.js';
import { parseZoneGroupState, parseDeviceDescription } from '../src/sonos/discovery.js';
import { toSonosUri } from '../src/sonos/player.js';
import { resolveRecords } from '../src/cast/discovery.js';
import { JitterBuffer, makeChime, wavHeader } from '../src/audio.js';
import { cryptFrame, rtpPacket, senderReport, parseFeedback } from '../src/cast/streaming.js';

test('Cast: Nachricht kodieren und dekodieren', () => {
  const payload = { type: 'LOAD', requestId: 7, media: { contentId: 'http://x/ä.mp3' } };
  const frame = encodeMessage({ sourceId: 'sender-0', destinationId: 'receiver-0', namespace: NS.media, payload });
  assert.equal(frame.readUInt32BE(0), frame.length - 4);
  const msg = decodeMessage(frame.subarray(4));
  assert.equal(msg.sourceId, 'sender-0');
  assert.equal(msg.destinationId, 'receiver-0');
  assert.equal(msg.namespace, NS.media);
  assert.equal(msg.protocolVersion, 0);
  assert.deepEqual(msg.data, payload);
});

test('Cast: FrameReader setzt zerstückelte Frames zusammen', () => {
  const a = encodeMessage({ sourceId: 's', destinationId: 'd', namespace: NS.heartbeat, payload: { type: 'PING' } });
  const b = encodeMessage({ sourceId: 's', destinationId: 'd', namespace: NS.heartbeat, payload: { type: 'PONG', x: 'y'.repeat(300) } });
  const all = Buffer.concat([a, b]);
  const got = [];
  const r = new FrameReader((m) => got.push(m.data.type));
  for (let i = 0; i < all.length; i += 7) r.push(all.subarray(i, i + 7));
  assert.deepEqual(got, ['PING', 'PONG']);
});

test('Sonos: SOAP-Umschlag escaped Argumente', () => {
  const env = buildEnvelope('urn:x', 'SetAVTransportURI', { CurrentURIMetaData: '<a b="c">&</a>' });
  assert.match(env, /<CurrentURIMetaData>&lt;a b=&quot;c&quot;&gt;&amp;&lt;\/a&gt;<\/CurrentURIMetaData>/);
  assert.equal(xmlEscape("'"), '&apos;');
});

test('Sonos: Antwort parsen', () => {
  const xml = `<?xml version="1.0"?><s:Envelope xmlns:s="x"><s:Body><u:GetMediaInfoResponse xmlns:u="y">
    <NrTracks>1</NrTracks><CurrentURI>x-rincon-queue:RINCON_1#0</CurrentURI>
    <CurrentURIMetaData>&lt;DIDL-Lite&gt;&amp;amp;&lt;/DIDL-Lite&gt;</CurrentURIMetaData><Empty></Empty>
    </u:GetMediaInfoResponse></s:Body></s:Envelope>`;
  const r = parseResponse(xml);
  assert.equal(r.CurrentURI, 'x-rincon-queue:RINCON_1#0');
  assert.equal(r.CurrentURIMetaData, '<DIDL-Lite>&amp;</DIDL-Lite>');
  assert.equal(r.NrTracks, '1');
  assert.equal(r.Empty, '');
});

test('Sonos: Topologie parsen, unsichtbare Player ausblenden', () => {
  const state = `<ZoneGroupState><ZoneGroups>
    <ZoneGroup Coordinator="RINCON_A" ID="RINCON_A:1">
      <ZoneGroupMember UUID="RINCON_A" Location="http://192.168.1.10:1400/xml/device_description.xml" ZoneName="K&amp;üche" Invisible="0">
        <Satellite UUID="RINCON_S" Location="http://192.168.1.13:1400/xml/device_description.xml" ZoneName="Sub"/>
      </ZoneGroupMember>
      <ZoneGroupMember UUID="RINCON_B" Location="http://192.168.1.11:1400/xml/device_description.xml" ZoneName="Bad"/>
    </ZoneGroup>
    <ZoneGroup Coordinator="RINCON_C" ID="RINCON_C:2">
      <ZoneGroupMember UUID="RINCON_C" Location="http://192.168.1.12:1400/xml/device_description.xml" ZoneName="Büro"/>
      <ZoneGroupMember UUID="RINCON_D" Location="http://192.168.1.14:1400/xml/device_description.xml" ZoneName="Büro" Invisible="1"/>
    </ZoneGroup></ZoneGroups></ZoneGroupState>`;
  const p = parseZoneGroupState(state);
  assert.deepEqual(p.map((x) => x.name), ['K&üche', 'Bad', 'Büro']);
  assert.equal(p[0].coordinator, true);
  assert.equal(p[1].coordinator, false);
  assert.equal(p[1].host, '192.168.1.11');
  // Gleiches Ergebnis, wenn der Text noch escaped ankommt.
  assert.equal(parseZoneGroupState(xmlEscape(state)).length, 3);
});

test('Sonos: Stream-URI als Radio', () => {
  assert.equal(toSonosUri('http://192.168.1.5:8080/stream/ab.mp3'), 'x-rincon-mp3radio://192.168.1.5:8080/stream/ab.mp3');
});

test('Cast: mDNS-Records auflösen', () => {
  const inst = 'Nest-Audio-abc._googlecast._tcp.local';
  const devices = resolveRecords([
    { type: 'PTR', name: '_googlecast._tcp.local', data: inst },
    { type: 'SRV', name: inst, data: { port: 8009, target: 'abc.local' } },
    { type: 'TXT', name: inst, data: [Buffer.from('id=abc'), Buffer.from('fn=Wohnzimmer'), Buffer.from('md=Google Nest Audio'), Buffer.from('ca=199172')] },
    { type: 'A', name: 'abc.local', data: '192.168.1.30' },
    { type: 'PTR', name: '_googlecast._tcp.local', data: 'grp._googlecast._tcp.local' },
    { type: 'SRV', name: 'grp._googlecast._tcp.local', data: { port: 32187, target: 'abc.local' } },
    { type: 'TXT', name: 'grp._googlecast._tcp.local', data: ['id=g1', 'fn=Erdgeschoss', 'md=Google Cast Group'] },
  ]);
  assert.equal(devices.length, 2);
  assert.deepEqual(devices[0], { id: 'cast:abc', kind: 'cast', name: 'Wohnzimmer', model: 'Google Nest Audio', host: '192.168.1.30', port: 8009, isGroup: false, isVideo: false });
  assert.equal(devices[1].isGroup, true);
  assert.equal(devices[1].port, 32187);
});

test('Jitterpuffer: Vorpuffer, Unterlauf, Überlauf', () => {
  const jb = new JitterBuffer({ prebufferMs: 20, maxMs: 100 });
  const ms = (n) => Buffer.alloc(48 * 2 * n, 1);
  assert.equal(jb.pull(960 * 2).every((b) => b === 0), true, 'vor dem Vorpuffer: Stille');
  jb.push(ms(20));
  assert.equal(jb.pull(960 * 2).every((b) => b === 1), true, 'nach Vorpuffer: Daten');
  assert.equal(jb.pull(960 * 2).every((b) => b === 0), true, 'Unterlauf: Stille');
  assert.equal(jb.underruns, 1);
  for (let i = 0; i < 20; i++) jb.push(ms(20));
  assert.ok(jb.length <= 48 * 2 * 100, 'Überlauf wird gekappt');
});

test('Gong hat Signal', () => {
  const c = makeChime();
  const pcm = new Int16Array(c.buffer, c.byteOffset, c.length / 2);
  assert.ok(Math.max(...pcm.slice(0, 20000)) > 5000);
});

test('Sonos S1: Gerätebeschreibung als Fallback', () => {
  const xml = `<root><device><roomName>K&amp;üche</roomName><displayName>Play:1</displayName><modelName>Sonos PLAY:1</modelName>
    <UDN>uuid:RINCON_000E58AABBCC01400</UDN></device></root>`;
  const p = parseDeviceDescription(xml, '192.168.1.50');
  assert.equal(p.id, 'sonos:RINCON_000E58AABBCC01400');
  assert.equal(p.name, 'K&üche');
  assert.equal(p.model, 'Sonos PLAY:1');
  assert.equal(p.host, '192.168.1.50');
  assert.equal(parseDeviceDescription('<root/>', 'x'), null);
});

// Prüfwerte aus Nerahikada/chromecast-sink (MIT), dort gegen einen echten Nest Mini bestätigt.
test('Cast-Echtzeit: RTP, RTCP und Verschlüsselung byte-genau', () => {
  const pkt = rtpPacket({ frameId: 5, timestamp: 5 * 480, ssrc: 0xdeadbeef, payload: Buffer.from('payload') });
  assert.equal(pkt.toString('hex'), '80ff000500000960deadbeefc00500000000057061796c6f6164');
  const pkt300 = rtpPacket({ frameId: 300, timestamp: 300 * 480, ssrc: 0xdeadbeef, payload: Buffer.from('xy') });
  assert.equal(pkt300.toString('hex'), '80ff012c00023280deadbeefc02c000000002c7879');
  const key = Buffer.from('000102030405060708090a0b0c0d0e0f', 'hex');
  const mask = Buffer.from('f0f1f2f3f4f5f6f7f8f9fafbfcfdfeff', 'hex');
  const enc = (id) => cryptFrame(key, mask, id, Buffer.from('0123456789abcdef')).toString('hex');
  assert.equal(enc(0), '5696f5db0067077faf68bf655072c8cb');
  assert.equal(enc(5), '32f6787cc44c4201f466acc715997af9');
  assert.equal(enc(256), 'da4c3a84b5565c4161b5d95ebcffa2d4');
  const sr = senderReport({ ssrc: 0xdeadbeef, timeMs: (0xcd408152 - 2208988800) * 1000 + 500, timestamp: 0x5a6ae, packets: 0x3039, octets: 0xf1206 });
  assert.equal(sr.toString('hex'), '80c80006deadbeefcd408152800000000005a6ae00003039000f1206');
  const fb = Buffer.from('80cf000100000001' + '8fce0005' + '00000001' + 'deadbeef' + '43415354' + '07' + '01' + '00c8' + '09ffff00', 'hex');
  assert.deepEqual(parseFeedback(fb, 0xdeadbeef), { checkpoint: 7, delayMs: 200, lost: [9] });
  assert.equal(parseFeedback(fb, 1), null);
});

test('WAV-Kopf: 48 kHz, stereo, 16 Bit', () => {
  const h = wavHeader();
  assert.equal(h.length, 44);
  assert.equal(h.toString('latin1', 0, 4) + h.toString('latin1', 8, 16), 'RIFFWAVEfmt ');
  assert.equal(h.readUInt16LE(22), 2);
  assert.equal(h.readUInt32LE(24), 48000);
  assert.equal(h.readUInt32LE(28), 192000);
});
