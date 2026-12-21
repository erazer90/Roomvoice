// Roomvoice Client: Push-to-Talk, Mikrofon -> WebSocket, Gerätewahl.
const $ = (id) => document.getElementById(id);
const store = {
  get: (k, d) => {
    try {
      const v = localStorage.getItem(`rv.${k}`);
      return v === null ? d : JSON.parse(v);
    } catch {
      return d;
    }
  },
  set: (k, v) => localStorage.setItem(`rv.${k}`, JSON.stringify(v)),
};

const ui = {
  ptt: $('ptt'), status: $('status'), detail: $('detail'), level: $('level'), conn: $('conn'),
  volume: $('volume'), volumeOut: $('volume-out'), latch: $('latch'), list: $('device-list'),
};

const app = {
  pin: store.get('pin', ''),
  devices: [],
  selected: new Set(store.get('selected', [])),
  ws: null,
  clientId: null,
  server: { state: 'idle', devices: [] },
  talking: false, // lokal: Taste aktiv
  audio: null,
  lastSummary: null,
};

// ---------- Server ----------
async function api(path) {
  const res = await fetch(path, { headers: { 'x-pin': app.pin } });
  if (res.status === 401) {
    await askPin();
    return api(path);
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

function askPin() {
  return new Promise((resolve) => {
    const dlg = $('pin-dialog');
    $('pin-input').value = '';
    dlg.addEventListener(
      'close',
      () => {
        app.pin = $('pin-input').value;
        store.set('pin', app.pin);
        resolve();
      },
      { once: true },
    );
    dlg.showModal();
  });
}

function connectWs() {
  // Relativ zur Seite: läuft direkt und hinter dem Pfad von Home Assistant.
  const url = new URL('ws', document.baseURI);
  url.protocol = url.protocol.replace('http', 'ws');
  if (app.pin) url.searchParams.set('pin', app.pin);
  const ws = new WebSocket(url);
  ws.binaryType = 'arraybuffer';
  app.ws = ws;
  ws.onopen = () => {
    ui.conn.classList.add('on');
    render();
  };
  ws.onclose = () => {
    ui.conn.classList.remove('on');
    app.clientId = null;
    if (app.talking) stopTalking();
    app.server = { state: 'idle', devices: [] };
    render();
    setTimeout(connectWs, 1500);
  };
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.type === 'hello') app.clientId = msg.clientId;
    else if (msg.type === 'state') onState(msg);
    else if (msg.type === 'error') {
      app.talking = false;
      releaseMic();
      showStatus(msg.message, '');
      render();
    }
  };
}

const wsSend = (obj) => app.ws?.readyState === 1 && app.ws.send(typeof obj === 'string' || obj instanceof ArrayBuffer ? obj : JSON.stringify(obj));

function onState(st) {
  if (st.state === 'done') {
    if (st.mine) app.lastSummary = st;
    return render();
  }
  app.server = st;
  if (st.mine && st.state === 'ending') releaseMic();
  if (!st.mine && st.state === 'idle' && app.talking) {
    // Server kennt keine Sitzung mehr (z. B. Neustart).
    app.talking = false;
    releaseMic();
  }
  render();
}

// ---------- Mikrofon ----------
async function ensureMic() {
  if (app.audio) return app.audio;
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('Kein Mikrofonzugriff (HTTPS nötig).');
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
  });
  let ctx;
  let source;
  try {
    ctx = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
    source = ctx.createMediaStreamSource(stream);
  } catch {
    // Firefox mischt keine Abtastraten: dann Standardrate, der Worklet rechnet um.
    ctx?.close();
    ctx = new AudioContext({ latencyHint: 'interactive' });
    source = ctx.createMediaStreamSource(stream);
  }
  await ctx.audioWorklet.addModule('worklet.js');
  const node = new AudioWorkletNode(ctx, 'pcm-capture', { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1 });
  node.port.onmessage = ({ data }) => {
    ui.level.style.transform = `scale(${1 + Math.min(0.25, data.level * 1.5)})`;
    const s = app.server;
    if (app.talking && s.mine && s.state === 'live') wsSend(data.pcm);
  };
  source.connect(node);
  // Safari rechnet nur Knoten, die am Ausgang hängen. Lautstärke 0, damit das Handy nichts abspielt.
  const mute = new GainNode(ctx, { gain: 0 });
  node.connect(mute).connect(ctx.destination);
  app.audio = { stream, ctx, node };
  // Browser starten Audio erst nach einem abgeschlossenen Tippen. Beim allerersten Halten kann das noch fehlen.
  if (ctx.state !== 'running') await Promise.race([ctx.resume(), new Promise((r) => setTimeout(r, 1000))]);
  if (ctx.state !== 'running') {
    releaseMic();
    throw new Error('Bitte loslassen und noch einmal gedrückt halten.');
  }
  return app.audio;
}

function releaseMic() {
  const a = app.audio;
  if (!a) return;
  app.audio = null;
  a.stream.getTracks().forEach((t) => t.stop());
  a.node.port.onmessage = null;
  a.ctx.close().catch(() => {});
  ui.level.style.transform = '';
}

// ---------- Push-to-Talk ----------
async function startTalking() {
  if (app.talking || isBusyByOther()) return;
  const targets = [...app.selected].filter((id) => app.devices.some((d) => d.id === id));
  if (!targets.length) return showStatus('Erst Lautsprecher auswählen', '');
  app.talking = true;
  app.lastSummary = null;
  render();
  // Start sofort senden, Mikrofon parallel öffnen: Lautsprecher brauchen ohnehin länger.
  wsSend({ type: 'start', targets, volume: Number(ui.volume.value) });
  try {
    await ensureMic();
    if (!app.talking) releaseMic();
  } catch (err) {
    stopTalking();
    showStatus('Mikrofon nicht verfügbar', err.message);
  }
}

function stopTalking() {
  if (!app.talking) return;
  app.talking = false;
  wsSend({ type: 'stop' });
  // Mikrofon kurz offen lassen? Nein: sofort schließen, alles danach wäre ohnehin verworfen.
  releaseMic();
  render();
}

function isBusyByOther() {
  const s = app.server;
  return s.state !== 'idle' && !s.mine;
}

function bindPtt() {
  const b = ui.ptt;
  b.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    if (ui.latch.checked) {
      app.talking ? stopTalking() : startTalking();
      return;
    }
    b.setPointerCapture(e.pointerId);
    startTalking();
  });
  const up = () => {
    if (!ui.latch.checked) stopTalking();
  };
  b.addEventListener('pointerup', up);
  b.addEventListener('pointercancel', up);
  b.addEventListener('contextmenu', (e) => e.preventDefault());
  // Leertaste am Desktop.
  window.addEventListener('keydown', (e) => {
    if (e.code !== 'Space' || e.repeat || e.target.tagName === 'INPUT') return;
    e.preventDefault();
    ui.latch.checked ? (app.talking ? stopTalking() : startTalking()) : startTalking();
  });
  window.addEventListener('keyup', (e) => {
    if (e.code === 'Space' && !ui.latch.checked && e.target.tagName !== 'INPUT') stopTalking();
  });
  // App in den Hintergrund = loslassen.
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) stopTalking();
  });
}

// ---------- Darstellung ----------
const STATUS = {
  idle: ['Gedrückt halten zum Sprechen', ''],
  connecting: ['Verbinde Lautsprecher…', 'Noch nicht sprechen'],
  chime: ['Gong…', 'Gleich geht’s los'],
  live: ['LIVE: Sprich jetzt', ''],
  ending: ['Lautsprecher spielen aus…', 'Danach läuft wieder, was vorher lief'],
};

function showStatus(text, detail) {
  ui.status.textContent = text;
  ui.detail.textContent = detail || '';
}

function render() {
  const s = app.server;
  const mine = s.mine;
  ui.ptt.className = 'ptt';
  if (app.talking) ui.ptt.classList.add('pressed');
  if (s.state !== 'idle' && mine) ui.ptt.classList.add(s.state);
  ui.ptt.disabled = isBusyByOther() || !app.ws || app.ws.readyState !== 1;

  if (isBusyByOther()) {
    showStatus('Andere Durchsage läuft', s.devices.map((d) => d.name).join(', '));
  } else if (s.state !== 'idle' && mine) {
    const [t, d] = STATUS[s.state] || [s.state, ''];
    showStatus(t, s.message || d);
  } else if (app.talking) {
    showStatus('Starte…', '');
  } else if (app.lastSummary) {
    const problems = app.lastSummary.devices
      .filter((d) => d.error || d.warnings?.length)
      .map((d) => `${d.name}: ${d.error || d.warnings.join('; ')}`);
    showStatus(problems.length ? 'Fertig, mit Hinweisen' : 'Fertig', problems.join('\n') || app.lastSummary.message || '');
  } else {
    showStatus(...STATUS.idle);
    if (ui.latch.checked) ui.status.textContent = 'Tippen zum Sprechen';
  }
  renderDevices();
}

function renderDevices() {
  const live = new Map((app.server.mine || app.server.state === 'done' ? app.server.devices : []).map((d) => [d.id, d]));
  if (app.lastSummary && app.server.state === 'idle') for (const d of app.lastSummary.devices) live.set(d.id, d);
  if (!app.devices.length) {
    ui.list.innerHTML = '<p class="muted">Keine Lautsprecher gefunden. Läuft der Server im selben Netz (Docker: network_mode host)?</p>';
    return;
  }
  const groups = [
    ['Sonos', app.devices.filter((d) => d.kind === 'sonos')],
    ['Google Nest / Cast', app.devices.filter((d) => d.kind === 'cast')],
  ];
  ui.list.replaceChildren();
  for (const [label, items] of groups) {
    if (!items.length) continue;
    const h = document.createElement('div');
    h.className = 'group-label';
    h.textContent = label;
    ui.list.append(h);
    for (const d of items) {
      const row = document.createElement('label');
      row.className = 'device';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = app.selected.has(d.id);
      cb.disabled = app.talking;
      cb.addEventListener('change', () => {
        cb.checked ? app.selected.add(d.id) : app.selected.delete(d.id);
        store.set('selected', [...app.selected]);
      });
      const name = document.createElement('span');
      name.className = 'name';
      name.textContent = d.name;
      const sub = document.createElement('span');
      sub.className = 'sub';
      const bits = [];
      if (d.isGroup) bits.push('Lautsprechergruppe');
      else if (d.isVideo) bits.push(`${d.model || 'Cast'} (Bildschirm)`);
      else if (d.model) bits.push(d.model);
      if (d.kind === 'sonos' && d.coordinator && d.groupMembers?.length) bits.push(`spielt mit: ${d.groupMembers.join(', ')}`);
      if (d.kind === 'sonos' && !d.coordinator && d.groupMembers?.length) bits.push('in Gruppe');
      sub.textContent = bits.join(' · ');
      name.append(sub);
      row.append(cb, name);
      const st = live.get(d.id);
      if (st) {
        const badge = document.createElement('span');
        badge.className = `badge ${st.status}`;
        badge.textContent = { prepare: 'bereite vor', playing: 'puffert', connected: 'empfängt', error: 'Fehler', restored: 'zurückgesetzt' }[st.status] || st.status;
        if (st.error) badge.title = st.error;
        row.append(badge);
      }
      ui.list.append(row);
    }
  }
}

async function loadDevices(refresh = false) {
  if (refresh) ui.list.innerHTML = '<p class="muted">Suche Lautsprecher…</p>';
  try {
    const r = await api(`api/devices${refresh ? '?refresh=1' : ''}`);
    app.devices = r.devices;
    if (!r.devices.length && !refresh && !r.lastScan) setTimeout(() => loadDevices(), 2500);
  } catch (err) {
    ui.list.innerHTML = `<p class="muted">Fehler: ${err.message}</p>`;
    return;
  }
  render();
}

// ---------- Start ----------
async function init() {
  const info = await fetch('api/info').then((r) => r.json());
  if (!window.isSecureContext) {
    $('insecure').hidden = false;
    $(info.ingress ? 'insecure-ha' : 'insecure-direct').hidden = false;
    $('ca-link').href = `http://${location.hostname}:${info.httpPort}/ca.crt`;
    $('https-link').href = `https://${location.hostname}:${info.httpsPort}/`;
  }
  if (!info.ingress && 'serviceWorker' in navigator && window.isSecureContext) navigator.serviceWorker.register('sw.js').catch(() => {});

  if (info.pinRequired && !app.pin) await askPin();
  ui.volume.value = store.get('volume', info.announceVolume);
  ui.volumeOut.value = ui.volume.value;
  ui.volume.addEventListener('input', () => {
    ui.volumeOut.value = ui.volume.value;
    store.set('volume', Number(ui.volume.value));
  });
  ui.latch.checked = store.get('latch', false);
  ui.latch.addEventListener('change', () => {
    store.set('latch', ui.latch.checked);
    render();
  });
  $('all').addEventListener('click', () => {
    // Fernseher nur auf ausdrückliche Auswahl.
    app.devices.filter((d) => !d.isVideo).forEach((d) => app.selected.add(d.id));
    store.set('selected', [...app.selected]);
    render();
  });
  $('none').addEventListener('click', () => {
    app.selected.clear();
    store.set('selected', []);
    render();
  });
  $('refresh').addEventListener('click', () => loadDevices(true));
  bindPtt();
  connectWs();
  await loadDevices();
}

init().catch((err) => showStatus('Fehler beim Start', err.message));
