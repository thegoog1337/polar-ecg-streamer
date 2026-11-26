import { EcgChart, PoincareChart, TimeChart, formatClock } from './charts.js';
import { ecgCsv, hrCsv, printReport, rrCsv, saveFile } from './export.js';
import { Session } from './session.js';
import { BleSource, LinkState, SimulatedSource } from './sources.js';

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
// ?demo starts the simulator; ?embed additionally hides everything that needs a
// sensor, for showing the app inside another page.
const embedded = params.has('embed');
const clockNow = () => performance.now() / 1000;

// ------------------------------------------------------------- preferences
const PREFS_KEY = 'polar-ecg-streamer';
const narrow = window.matchMedia('(max-width: 700px)').matches;
const prefs = {
  ecgWindow: narrow ? 5 : 10,
  ecgGain: 'auto',
  filtered: true,
  ecgEnabled: true,
  trendWindow: 300,
  hrvWindow: 120,
  ...readPrefs(),
};

function readPrefs() {
  try {
    return JSON.parse(localStorage.getItem(PREFS_KEY)) ?? {};
  } catch {
    return {};
  }
}

function savePrefs() {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch { /* private mode */ }
}

// -------------------------------------------------------------------- state
const session = new Session();
let source = null;        // the active data source (Bluetooth or demo)
let ble = null;
let demo = null;
let sensor = null;        // {name, model, firmware, hasEcg} of the connected sensor
let lastSensorKey = null;
let statsDirty = true;
let lastSlowUpdate = 0;
let wakeLock = null;

const ecgChart = new EcgChart($('ecgCanvas'), session, $('ecgTip'));
const hrChart = new TimeChart($('hrCanvas'), $('hrTip'), {
  color: 'hr', unit: 'bpm', step: 10, minSpan: 30, fill: true, fallback: [50, 80],
});
const rrChart = new TimeChart($('rrCanvas'), $('rrTip'), {
  color: 'rr', unit: 'ms', step: 100, minSpan: 300, dots: true, fallback: [700, 1100],
});
const poincare = new PoincareChart($('poincareCanvas'), $('poincareTip'));

// Hovering one trend chart shows the same moment in the other.
hrChart.onHover = (t) => rrChart.setHover(t);
rrChart.onHover = (t) => hrChart.setHover(t);

ecgChart.windowS = prefs.ecgWindow;
ecgChart.gain = prefs.ecgGain;
ecgChart.filtered = prefs.filtered;

// ------------------------------------------------------------------ sources
function attach(src) {
  const mine = (fn) => (...args) => { if (src === source) fn(...args); };

  src.on('state', mine((state, detail) => {
    if (state === LinkState.CONNECTING) {
      // A different sensor starts a new recording; the same one continues it.
      const key = `${src.kind}:${src.deviceId}`;
      if (lastSensorKey && lastSensorKey !== key && !session.isEmpty) resetSession();
      lastSensorKey = key;
    }
    if (state !== LinkState.CONNECTED) session.markEcgInterrupted();
    if (state === LinkState.DISCONNECTED) sensor = null;
    renderLink(state, detail);
    syncWakeLock();
    watchForSilence(state === LinkState.CONNECTED);
  }));
  src.on('info', mine((info) => {
    sensor = info;
    renderLink(src.state, info.name);
  }));
  src.on('battery', mine(renderBattery));
  src.on('hr', mine((m, clock) => {
    session.addHeartRate(m, clock);
    statsDirty = true;
  }));
  src.on('ecg', mine((frame, clock) => {
    session.addEcg(frame, clock);
    ecgChart.noteFrame(frame.samples.length);
  }));
  src.on('ecgStreaming', mine((on) => {
    if (!on) session.markEcgInterrupted();
    renderEcgState();
  }));
  src.on('message', mine(showToast));
  src.on('log', logLine);
  return src;
}

async function activate(next) {
  if (source && source !== next && source.state !== LinkState.DISCONNECTED) await source.disconnect();
  source = next;
  source.ecgWanted = prefs.ecgEnabled;
  await source.connect();
}

function resetSession() {
  session.reset();
  ecgChart.reset();
  statsDirty = true;
}

// ------------------------------------------------------------------ top bar
const connectBtn = $('connectBtn');
const demoBtn = $('demoBtn');

connectBtn.addEventListener('click', async () => {
  if (source && source.state !== LinkState.DISCONNECTED) {
    await source.disconnect();
    return;
  }
  if (!BleSource.supported) {
    showUnsupported();
    return;
  }
  ble ??= attach(new BleSource());
  await activate(ble);
});

demoBtn.addEventListener('click', () => startDemo(0));

function startDemo(prefillS) {
  demo = attach(new SimulatedSource({ prefillS }));
  return activate(demo);
}

function renderLink(state, detail) {
  const status = $('status');
  status.dataset.state = state;
  const name = sensor?.name || detail || 'sensor';
  $('statusText').textContent = {
    [LinkState.DISCONNECTED]: 'Not connected',
    [LinkState.CONNECTING]: `Connecting to ${name} ...`,
    [LinkState.CONNECTED]: source?.kind === 'demo' ? 'Demo · simulated Polar H10' : `Connected · ${name}`,
    [LinkState.RECONNECTING]: `Connection lost · reconnecting to ${name} ...`,
  }[state];

  const busy = state !== LinkState.DISCONNECTED;
  connectBtn.textContent = state === LinkState.CONNECTED ? 'Disconnect' : busy ? 'Cancel' : 'Connect sensor';
  connectBtn.classList.toggle('is-connected', busy);
  demoBtn.hidden = busy;

  const meta = [];
  if (sensor?.model && !sensor.name.includes(sensor.model)) meta.push(sensor.model);
  if (sensor?.firmware) meta.push(`firmware ${sensor.firmware}`);
  $('deviceMeta').textContent = state === LinkState.CONNECTED ? meta.join(' · ') : '';
  if (!busy) $('battery').hidden = true;
  $('heart').classList.toggle('beating', state === LinkState.CONNECTED);
  renderEcgState();
}

function renderBattery(percent) {
  $('battery').hidden = false;
  $('battery').classList.toggle('low', percent <= 15);
  $('batteryText').textContent = `${percent} %`;
  $('batteryFill').setAttribute('width', String(Math.max(1.5, (17 * percent) / 100)));
}

function renderEcgState() {
  const connected = source?.state === LinkState.CONNECTED;
  const hasData = session.ecgRaw.length > 0;
  const empty = $('ecgEmpty');
  let text = '';
  if (!hasData) {
    if (!connected) text = 'Connect a Polar H10 to see the ECG';
    else if (sensor && !sensor.hasEcg) text = 'This sensor has no ECG. The Polar H9 delivers heart rate and RR intervals only.';
    else if (!prefs.ecgEnabled) text = 'ECG stream is switched off';
    else text = 'Waiting for ECG data ...';
  }
  // The first seconds after a stream start are amplifier settling, not heart signal.
  if (hasData && session.ecgSettling && prefs.filtered && session.ecgFiltered.length < session.fs * 8) text = 'ECG signal is settling ...';
  empty.textContent = text;
  empty.hidden = !text;
  $('ecgBtn').setAttribute('aria-pressed', String(prefs.ecgEnabled));
  $('ecgBtn').disabled = connected && sensor ? !sensor.hasEcg : false;
}

// ------------------------------------------------------------------ banners
let toastTimer = null;
function showToast(text) {
  const toast = $('toast');
  toast.textContent = text;
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.hidden = true; }, 20000);
  logLine(`Shown: ${text}`);
}

/** Connection steps, kept on the page so a problem can be read off (and copied) afterwards. */
const logLines = [];
function logLine(text) {
  const time = new Date().toLocaleTimeString([], { hour12: false });
  logLines.push(`${time}  ${text}`);
  if (logLines.length > 200) logLines.shift();
  const box = $('log');
  box.textContent = logLines.join('\n');
  box.scrollTop = box.scrollHeight;
}

/** Connected but silent usually means the strap is not worn or the electrodes are dry. */
let silenceTimer = null;
function watchForSilence(connected) {
  clearTimeout(silenceTimer);
  if (!connected) return;
  const before = session.hrT.length + session.rrMs.length;
  silenceTimer = setTimeout(() => {
    const silent = session.hrT.length + session.rrMs.length === before;
    if (silent && source?.state === LinkState.CONNECTED && session.contact !== false) {
      showToast('Connected, but the strap sends no heart rate yet. Is it worn, with moistened electrodes?');
    }
  }, 10000);
}

function showUnsupported() {
  const notice = $('notice');
  const ios = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  let html;
  if (!window.isSecureContext) {
    html = '<b>Bluetooth needs a secure page.</b> Open this app over https:// (or on localhost).';
  } else if (ios) {
    html = '<b>Safari on iPhone and iPad cannot use Bluetooth sensors.</b> Open this page in the free '
      + '<a href="https://apps.apple.com/app/id1492822055" target="_blank" rel="noopener">Bluefy browser</a> instead - no app install of this tool is needed.';
  } else {
    html = '<b>This browser has no Web Bluetooth.</b> Use Chrome or Edge on Windows, macOS, Linux or Android.';
  }
  notice.innerHTML = `${html} You can still try the <b>Demo</b>.`;
  notice.hidden = false;
}

// ----------------------------------------------------------------- controls
function bindSeg(id, current, onChange) {
  const buttons = [...$(id).querySelectorAll('button')];
  const parse = (raw) => (Number.isNaN(Number(raw)) ? raw : Number(raw));
  const paint = (value) => buttons.forEach((b) => b.setAttribute('aria-pressed', String(parse(b.dataset.value) === value)));
  paint(current);
  for (const b of buttons) {
    b.addEventListener('click', () => {
      const value = parse(b.dataset.value);
      paint(value);
      onChange(value);
      savePrefs();
    });
  }
}

bindSeg('ecgWindowSeg', prefs.ecgWindow, (v) => {
  prefs.ecgWindow = v;
  ecgChart.windowS = v;
  ecgChart.dirty = true;
});
bindSeg('ecgGainSeg', prefs.ecgGain, (v) => {
  prefs.ecgGain = v;
  ecgChart.gain = v;
  ecgChart.dirty = true;
});
bindSeg('trendWindowSeg', prefs.trendWindow, (v) => {
  prefs.trendWindow = v;
  statsDirty = true;
});
bindSeg('hrvWindowSeg', prefs.hrvWindow, (v) => {
  prefs.hrvWindow = v;
  statsDirty = true;
});

const filterBtn = $('filterBtn');
filterBtn.setAttribute('aria-pressed', String(prefs.filtered));
filterBtn.addEventListener('click', () => {
  prefs.filtered = !prefs.filtered;
  filterBtn.setAttribute('aria-pressed', String(prefs.filtered));
  ecgChart.filtered = prefs.filtered;
  ecgChart.hasRange = false;
  ecgChart.dirty = true;
  savePrefs();
});

const pauseBtn = $('pauseBtn');
pauseBtn.addEventListener('click', () => {
  const paused = !ecgChart.paused;
  ecgChart.setPaused(paused);
  pauseBtn.setAttribute('aria-pressed', String(paused));
  $('ecgBadge').hidden = !paused;
});

$('ecgBtn').addEventListener('click', () => {
  prefs.ecgEnabled = !prefs.ecgEnabled;
  savePrefs();
  source?.setEcgEnabled(prefs.ecgEnabled);
  renderEcgState();
});

$('resetBtn').addEventListener('click', () => {
  if (session.isEmpty || window.confirm('Discard the current recording and start a new session?')) resetSession();
});

const exportMenu = $('exportMenu');
exportMenu.addEventListener('click', async (e) => {
  const kind = e.target.dataset?.export;
  if (!kind) return;
  exportMenu.open = false;
  if (session.isEmpty) {
    showToast('Nothing recorded yet.');
    return;
  }
  if (kind === 'report') {
    printReport($('report'), session, {
      deviceName: sensor?.name,
      ecgEndIndex: ecgChart.paused ? ecgChart.viewEnd : session.ecgRaw.length,
    });
  } else if (kind === 'rr') {
    await saveFile(session, 'rr', rrCsv(session));
  } else if (kind === 'hr') {
    await saveFile(session, 'hr', hrCsv(session));
  } else if (kind === 'ecg') {
    if (!session.ecgRaw.length) showToast('No ECG recorded in this session.');
    else await saveFile(session, 'ecg', ecgCsv(session));
  }
});
document.addEventListener('click', (e) => {
  if (!exportMenu.contains(e.target)) exportMenu.open = false;
});

// ------------------------------------------------------------- screen lock
async function syncWakeLock() {
  const want = source?.state === LinkState.CONNECTED && document.visibilityState === 'visible';
  try {
    if (want && !wakeLock && navigator.wakeLock) {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    } else if (!want && wakeLock) {
      await wakeLock.release();
    }
  } catch { /* not allowed or not supported: the screen may dim, nothing else breaks */ }
}
document.addEventListener('visibilitychange', syncWakeLock);

// ------------------------------------------------------------------ render
function sessionNow() {
  // While a sensor is connected the session clock runs; otherwise it stops at the last sample.
  return source?.state === LinkState.CONNECTED ? Math.max(session.now(clockNow()), session.durationS) : session.durationS;
}

const text = (id, value) => { $(id).textContent = value; };
const num = (v, digits = 0) => (v == null ? '--' : v.toFixed(digits));

function renderStats() {
  const now = sessionNow();

  // --- heart rate ---------------------------------------------------------
  const hr = session.hrSummary();
  const noContact = session.contact === false && source?.state === LinkState.CONNECTED;
  text('hrValue', hr && !noContact ? String(hr.current) : '--');
  const sub = $('hrSub');
  sub.classList.toggle('alert', noContact);
  sub.textContent = noContact
    ? 'No skin contact - moisten the electrodes'
    : `avg ${hr ? Math.round(hr.mean) : '--'} · min ${hr ? hr.min : '--'} · max ${hr ? hr.max : '--'}`;
  if (hr) $('heart').style.animationDuration = `${(60 / Math.max(30, hr.current)).toFixed(2)}s`;
  document.title = hr && source?.state === LinkState.CONNECTED ? `${hr.current} bpm · Polar ECG Streamer` : 'Polar ECG Streamer';

  // --- HRV ----------------------------------------------------------------
  const windowS = prefs.hrvWindow === 'all' ? null : prefs.hrvWindow;
  const hrv = session.hrv(windowS, now);
  text('rmssdValue', num(hrv?.rmssd));
  text('sdnnValue', num(hrv?.sdnn));
  text('pnn50Value', num(hrv?.pnn50));
  text('meanRrValue', num(hrv?.meanRr));
  text('meanRrSub', hrv ? `equals ${hrv.meanHr.toFixed(0)} bpm` : 'average beat interval');
  text('sd1Value', hrv ? `${hrv.sd1.toFixed(1)} ms` : '--');
  text('sd2Value', hrv ? `${hrv.sd2.toFixed(1)} ms` : '--');
  text('sdRatioValue', hrv && hrv.sd1 > 0 ? (hrv.sd2 / hrv.sd1).toFixed(2) : '--');
  if (hrv) {
    const excluded = hrv.nArtifacts ? ` · ${hrv.nArtifacts} artifact${hrv.nArtifacts > 1 ? 's' : ''} excluded` : '';
    text('hrvNote', `${hrv.nIntervals} beats over ${formatClock(hrv.durationS)}${excluded}`);
  } else {
    text('hrvNote', session.rrMs.length ? 'Collecting beats ...' : 'Waiting for beats');
  }

  // --- charts -------------------------------------------------------------
  const trend = prefs.trendWindow;
  const range = trend === 'all' ? [0, Math.max(now, 60)] : now < trend ? [0, trend] : [now - trend, now];
  hrChart.setData(session.hrT.data, session.hrBpm.data);
  rrChart.setData(session.rrT.data, session.rrMs.data, session.rrFlag.data);
  hrChart.setRange(...range);
  rrChart.setRange(...range);
  poincare.setData(...session.poincare(windowS, now), hrv);

  // --- session bar --------------------------------------------------------
  const facts = $('sessionFacts');
  if (session.isEmpty) {
    facts.textContent = 'No data yet';
  } else {
    const beats = session.rrMs.length;
    const parts = [
      `Session ${formatClock(session.durationS)}`,
      `${beats} beats`,
      `${session.nArtifacts} artifact${session.nArtifacts === 1 ? '' : 's'}`,
    ];
    if (session.ecgRaw.length) parts.push(`ECG ${formatClock(session.ecgRaw.length / session.fs)}`);
    facts.replaceChildren(...parts.map((p) => Object.assign(document.createElement('span'), { textContent: p })));
    if (session.ecgLostSamples) {
      facts.append(Object.assign(document.createElement('span'), {
        className: 'alert',
        textContent: `${(session.ecgLostSamples / session.fs).toFixed(1)} s of ECG lost in transmission`,
      }));
    }
  }
  renderEcgState();
}

function frame(nowMs) {
  ecgChart.advance(nowMs);
  ecgChart.render();
  // New data redraws at once; the clock-driven parts tick along twice a second.
  if (statsDirty || nowMs - lastSlowUpdate > 500) {
    statsDirty = false;
    lastSlowUpdate = nowMs;
    renderStats();
  }
  hrChart.render();
  rrChart.render();
  poincare.render();
  requestAnimationFrame(frame);
}

// --------------------------------------------------------------------- boot
renderLink(LinkState.DISCONNECTED, '');
if (!BleSource.supported && !embedded) showUnsupported();
requestAnimationFrame(frame);

if (embedded) {
  document.documentElement.classList.add('embed');
  startDemo(Number(params.get('prefill')) || 240);
} else if (params.has('demo')) {
  startDemo(Number(params.get('prefill')) || 0);
}

// Handy for debugging in the browser console.
window.polar = { session, ecgChart, hrChart, rrChart, poincare, get source() { return source; } };
