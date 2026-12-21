// Sonos-Ansteuerung: Zustand sichern, Durchsage-Stream abspielen, Zustand wiederherstellen.
import { soap, xmlEscape } from './soap.js';
import { logger } from '../log.js';

const log = logger('sonos');

export const announcementDidl = (title = 'Durchsage') =>
  '<DIDL-Lite xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/" ' +
  'xmlns:r="urn:schemas-rinconnetworks-com:metadata-1-0/" xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/">' +
  `<item id="R:0/0/0" parentID="R:0/0" restricted="true"><dc:title>${xmlEscape(title)}</dc:title>` +
  '<upnp:class>object.item.audioItem.audioBroadcast</upnp:class>' +
  '<desc id="cdudn" nameSpace="urn:schemas-rinconnetworks-com:metadata-1-0/">SA_RINCON65031_</desc></item></DIDL-Lite>';

// http://host:port/pfad -> x-rincon-mp3radio://host:port/pfad (Sonos behandelt das als Live-Radio).
export const toSonosUri = (httpUrl) => httpUrl.replace(/^https?:\/\//, 'x-rincon-mp3radio://');

const I = { InstanceID: 0 };

export class SonosPlayer {
  constructor(device) {
    this.device = device;
    this.host = `${device.host}:${device.port || 1400}`;
  }

  async snapshot() {
    const [media, transport, position, volume, mute] = await Promise.all([
      soap(this.host, 'AVTransport', 'GetMediaInfo', I),
      soap(this.host, 'AVTransport', 'GetTransportInfo', I),
      soap(this.host, 'AVTransport', 'GetPositionInfo', I),
      soap(this.host, 'RenderingControl', 'GetVolume', { ...I, Channel: 'Master' }),
      soap(this.host, 'RenderingControl', 'GetMute', { ...I, Channel: 'Master' }),
    ]);
    this.snap = {
      uri: media.CurrentURI || '',
      meta: media.CurrentURIMetaData || '',
      state: transport.CurrentTransportState || 'STOPPED',
      track: Number(position.Track || 0),
      relTime: position.RelTime || '',
      volume: Number(volume.CurrentVolume ?? 0),
      mute: mute.CurrentMute === '1',
    };
    log.debug(this.device.name, 'Snapshot', this.snap);
    return this.snap;
  }

  async play(streamUrl, volume) {
    // Gruppenmitglied? Dann zuerst aus der Gruppe lösen, sonst lehnt Sonos SetAVTransportURI ab.
    if (this.snap?.uri.startsWith('x-rincon:')) {
      await soap(this.host, 'AVTransport', 'BecomeCoordinatorOfStandaloneGroup', I);
    }
    await soap(this.host, 'RenderingControl', 'SetMute', { ...I, Channel: 'Master', DesiredMute: 0 });
    await soap(this.host, 'RenderingControl', 'SetVolume', { ...I, Channel: 'Master', DesiredVolume: clampVol(volume) });
    await soap(this.host, 'AVTransport', 'SetAVTransportURI', {
      ...I,
      CurrentURI: toSonosUri(streamUrl),
      CurrentURIMetaData: announcementDidl(),
    });
    await soap(this.host, 'AVTransport', 'Play', { ...I, Speed: 1 });
  }

  // 'playing' | 'waiting' (puffert) | 'stopped'
  async playState() {
    const { CurrentTransportState: st } = await soap(this.host, 'AVTransport', 'GetTransportInfo', I);
    return st === 'PLAYING' ? 'playing' : st === 'TRANSITIONING' ? 'waiting' : 'stopped';
  }

  async restore() {
    const s = this.snap;
    const warnings = [];
    const step = async (label, fn) => {
      try {
        await fn();
      } catch (err) {
        warnings.push(`${label}: ${err.message}`);
      }
    };
    await step('Stop', () => soap(this.host, 'AVTransport', 'Stop', I));
    if (!s) return warnings;

    if (s.uri.startsWith('x-rincon:')) {
      // War Gruppenmitglied: wieder der alten Gruppe beitreten.
      await step('Gruppe', () => soap(this.host, 'AVTransport', 'SetAVTransportURI', { ...I, CurrentURI: s.uri, CurrentURIMetaData: '' }));
    } else if (s.uri) {
      await step('Quelle', () =>
        soap(this.host, 'AVTransport', 'SetAVTransportURI', { ...I, CurrentURI: s.uri, CurrentURIMetaData: s.meta }),
      );
      if (s.uri.startsWith('x-rincon-queue:') && s.track > 0) {
        await step('Titel', () => soap(this.host, 'AVTransport', 'Seek', { ...I, Unit: 'TRACK_NR', Target: s.track }));
        if (/^\d+:\d\d:\d\d$/.test(s.relTime) && s.relTime !== '0:00:00') {
          await step('Position', () => soap(this.host, 'AVTransport', 'Seek', { ...I, Unit: 'REL_TIME', Target: s.relTime }));
        }
      }
    }
    await step('Lautstärke', () =>
      soap(this.host, 'RenderingControl', 'SetVolume', { ...I, Channel: 'Master', DesiredVolume: s.volume }),
    );
    if (s.mute) await step('Stumm', () => soap(this.host, 'RenderingControl', 'SetMute', { ...I, Channel: 'Master', DesiredMute: 1 }));
    if (s.state === 'PLAYING' && s.uri && !s.uri.startsWith('x-rincon:')) {
      await step('Play', () => soap(this.host, 'AVTransport', 'Play', { ...I, Speed: 1 }));
    }
    if (/^x-sonos-vli:|^x-sonos-spotify:.*connect/i.test(s.uri)) {
      warnings.push('Vorherige Wiedergabe lief über AirPlay/Connect und lässt sich nicht fortsetzen.');
    }
    return warnings;
  }
}

const clampVol = (v) => Math.max(0, Math.min(100, Math.round(Number(v) || 0)));
