// Data sources: a real Polar strap over Web Bluetooth, and a simulator for demo mode.
//
// Both emit the same events:
//   state(state, detail)   one of LinkState
//   info({name, model, firmware, hasEcg})
//   battery(percent)
//   hr(measurement, clockSeconds)
//   ecg(frame, clockSeconds)
//   ecgStreaming(boolean)
//   message(text)          non-fatal problems worth showing
//   log(text)              one line per connection step, for troubleshooting

import * as p from './protocol.js';

export const LinkState = Object.freeze({
  DISCONNECTED: 'disconnected',
  CONNECTING: 'connecting',
  CONNECTED: 'connected',
  RECONNECTING: 'reconnecting',
});

const RECONNECT_ATTEMPTS = 10;
/** By default a Polar strap accepts one Bluetooth connection: a phone app that still holds it blocks everyone else. */
export const BUSY_HINT = 'If the strap is still connected to another device or app (your phone, for example), disconnect it there first.';
const PMD_TIMEOUT_MS = 5000;
const BATTERY_POLL_MS = 5 * 60 * 1000;

class Emitter {
  constructor() {
    this.handlers = new Map();
  }

  on(type, fn) {
    if (!this.handlers.has(type)) this.handlers.set(type, []);
    this.handlers.get(type).push(fn);
    return this;
  }

  emit(type, ...args) {
    for (const fn of this.handlers.get(type) ?? []) fn(...args);
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function withTimeout(promise, ms, what) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Error text including the DOMException name, which says more than the message alone. */
function describe(err) {
  const name = err?.name && err.name !== 'Error' ? `${err.name}: ` : '';
  return `${name}${err?.message ?? err}`;
}

function clockOf(event) {
  // event.timeStamp is taken when the notification arrived, even if the main
  // thread was busy. Fall back to "now" where a browser stamps events with a
  // different clock (some WebKit shells use wall-clock time).
  const now = performance.now();
  const stamp = event.timeStamp;
  return (stamp > 0 && stamp <= now && now - stamp < 5000 ? stamp : now) / 1000;
}

export class BleSource extends Emitter {
  static get supported() {
    return typeof navigator !== 'undefined' && !!navigator.bluetooth;
  }

  constructor() {
    super();
    this.kind = 'ble';
    this.device = null;
    this.state = LinkState.DISCONNECTED;
    this.ecgWanted = true;
    this.ecgOn = false;
    this.hasEcg = false;
    this.pmdControl = null;
    this.pmdWaiter = null;
    this.generation = 0;     // bumped on every (re)connect or disconnect to cancel stale work
    this.gatt = Promise.resolve(); // Web Bluetooth allows one GATT operation at a time
    this.batteryTimer = null;
    this._onDisconnected = () => this._handleLinkLost();
  }

  get deviceId() {
    return this.device?.id ?? null;
  }

  _setState(state, detail = '') {
    this.state = state;
    this.emit('state', state, detail);
  }

  /** Run GATT operations strictly one after another. */
  _op(fn) {
    const run = this.gatt.then(fn, fn);
    this.gatt = run.catch(() => {});
    return run;
  }

  /** Must be called from a user gesture (it opens the browser's device chooser). */
  async connect() {
    if (this.state !== LinkState.DISCONNECTED) return;
    let device;
    try {
      // Ask for the chooser straight away: nothing may be awaited before this
      // call (it needs the click that led here), and the browser's own answer
      // is more reliable than any check made beforehand.
      this.emit('log', 'Opening the device chooser');
      device = await navigator.bluetooth.requestDevice({
        filters: [{ namePrefix: 'Polar' }, { services: [p.HR_SERVICE] }],
        optionalServices: [p.HR_SERVICE, p.BATTERY_SERVICE, p.DEVICE_INFO_SERVICE, p.PMD_SERVICE],
      });
    } catch (err) {
      this.emit('log', `Chooser closed: ${describe(err)}`);
      if (err.name === 'NotFoundError' && /cancel/i.test(err.message)) return; // the user closed the chooser
      let hint = '';
      try {
        if ((await navigator.bluetooth.getAvailability?.()) === false) {
          this.emit('log', 'The browser reports Bluetooth as unavailable');
          // Chrome only notices an adapter that was present when it started.
          hint = ' The browser reports no usable Bluetooth: check that it is switched on, and restart the browser if the adapter was plugged in while it was running.';
        }
      } catch { /* diagnostics only */ }
      this.emit('message', `Bluetooth: ${describe(err).replace(/\.$/, '')}.${hint}`);
      return;
    }
    if (this.device && this.device !== device) {
      this.device.removeEventListener('gattserverdisconnected', this._onDisconnected);
    }
    this.device = device;
    device.addEventListener('gattserverdisconnected', this._onDisconnected);

    const gen = ++this.generation;
    this.emit('log', `Selected "${device.name ?? 'unnamed'}"`);
    this._setState(LinkState.CONNECTING, device.name ?? '');
    try {
      await this._open(gen);
    } catch (err) {
      if (gen !== this.generation) return;
      this.generation++;
      this.emit('log', `Connecting failed: ${describe(err)}`);
      this._setState(LinkState.DISCONNECTED, '');
      try { device.gatt.disconnect(); } catch { /* already gone */ }
      this.emit('message', `Could not connect: ${describe(err).replace(/\.$/, '')}. ${BUSY_HINT}`);
    }
  }

  async disconnect() {
    if (this.state === LinkState.DISCONNECTED) return;
    this.generation++;
    clearInterval(this.batteryTimer);
    const device = this.device;
    try {
      if (device?.gatt.connected && this.ecgOn) {
        await withTimeout(this._switchEcg(false), 2500, 'ECG stop');
      }
    } catch { /* best effort */ }
    this._setEcgOn(false);
    this._setState(LinkState.DISCONNECTED, '');
    try { device?.gatt.disconnect(); } catch { /* already gone */ }
  }

  async setEcgEnabled(enabled) {
    this.ecgWanted = enabled;
    if (this.state !== LinkState.CONNECTED || !this.hasEcg || this.ecgOn === enabled) return;
    try {
      await this._switchEcg(enabled);
    } catch (err) {
      this.emit('log', `ECG ${enabled ? 'start' : 'stop'} failed: ${describe(err)}`);
      this.emit('message', `ECG: ${describe(err)}`);
    }
  }

  // ------------------------------------------------------------- internals
  async _open(gen) {
    const device = this.device;
    const alive = () => {
      if (gen !== this.generation) throw new Error('cancelled');
    };

    const log = (text) => this.emit('log', text);
    log('Connecting to the GATT server');
    const server = await withTimeout(device.gatt.connect(), 20000, 'Connecting');
    alive();
    log('GATT connected');

    const hrService = await server.getPrimaryService(p.HR_SERVICE);
    const hrChar = await hrService.getCharacteristic(p.HR_MEASUREMENT);
    hrChar.addEventListener('characteristicvaluechanged', (e) => {
      try {
        this.emit('hr', p.parseHeartRateMeasurement(e.target.value), clockOf(e));
      } catch { /* malformed packet */ }
    });
    await this._op(() => hrChar.startNotifications());
    alive();
    log('Heart rate notifications on');

    const model = await this._readText(server, p.MODEL_NUMBER);
    const firmware = await this._readText(server, p.FIRMWARE_REVISION);
    alive();

    this.hasEcg = false;
    this.pmdControl = null;
    let pmdData = null;
    try {
      const pmd = await server.getPrimaryService(p.PMD_SERVICE);
      this.pmdControl = await pmd.getCharacteristic(p.PMD_CONTROL);
      pmdData = await pmd.getCharacteristic(p.PMD_DATA);
      try {
        const features = p.parsePmdFeatures(await this._op(() => this.pmdControl.readValue()));
        this.hasEcg = features.has(p.PMD_TYPE_ECG);
        log(`PMD features: ${[...features].join(', ') || 'none'}${this.hasEcg ? ' (ECG available)' : ''}`);
      } catch (err) {
        this.hasEcg = /h10/i.test(`${device.name} ${model}`);
        log(`PMD feature read failed (${describe(err)}); assuming ECG ${this.hasEcg ? 'available' : 'not available'}`);
      }
    } catch (err) {
      log(`No PMD service (${describe(err)}): heart rate only`); // H9 and other heart rate straps
    }
    alive();

    // The ECG channel is optional: if the sensor or the operating system refuses
    // it (pairing trouble, for example), heart rate and RR intervals still work.
    let ecgProblem = null;
    if (this.hasEcg) {
      try {
        this.pmdControl.addEventListener('characteristicvaluechanged', (e) => {
          const resp = p.parsePmdControlResponse(e.target.value);
          if (resp && this.pmdWaiter?.opcode === resp.opcode) this.pmdWaiter.resolve(resp);
        });
        pmdData.addEventListener('characteristicvaluechanged', (e) => {
          const frame = p.parseEcgFrame(e.target.value);
          if (frame?.samples.length) this.emit('ecg', frame, clockOf(e));
        });
        await this._op(() => this.pmdControl.startNotifications());
        await this._op(() => pmdData.startNotifications());
        log('ECG notifications on');
      } catch (err) {
        if (!server.connected) throw err; // the link itself is gone: let the caller deal with it
        this.hasEcg = false;
        ecgProblem = describe(err);
        log(`ECG channel could not be opened: ${ecgProblem}`);
      }
      alive();
    }

    this.emit('info', { name: device.name || model || 'Polar sensor', model, firmware, hasEcg: this.hasEcg });
    log(`Sensor: ${device.name || '?'}, model ${model || '?'}, firmware ${firmware || '?'}`);
    await this._setupBattery(server, gen);
    alive();

    this._setState(LinkState.CONNECTED, device.name ?? '');
    log('Connected');
    if (ecgProblem) this.emit('message', `Heart rate works, but the ECG channel could not be opened: ${ecgProblem}`);
    if (this.hasEcg && this.ecgWanted) {
      try {
        await this._switchEcg(true);
      } catch (err) {
        log(`ECG start failed: ${describe(err)}`);
        this.emit('message', `ECG: ${describe(err)}`);
      }
    }
  }

  async _setupBattery(server, gen) {
    clearInterval(this.batteryTimer);
    try {
      const service = await server.getPrimaryService(p.BATTERY_SERVICE);
      const level = await service.getCharacteristic(p.BATTERY_LEVEL);
      const read = async () => {
        if (gen !== this.generation || !server.connected) return;
        try {
          const value = await this._op(() => level.readValue());
          this.emit('battery', value.getUint8(0));
        } catch { /* try again next time */ }
      };
      await read();
      this.batteryTimer = setInterval(read, BATTERY_POLL_MS);
    } catch { /* no battery service */ }
  }

  async _readText(server, characteristic) {
    try {
      const service = await server.getPrimaryService(p.DEVICE_INFO_SERVICE);
      const char = await service.getCharacteristic(characteristic);
      const value = await this._op(() => char.readValue());
      return new TextDecoder().decode(value).replace(/\0.*$/s, '').trim();
    } catch {
      return '';
    }
  }

  async _switchEcg(on) {
    const control = this.pmdControl;
    const request = on ? p.buildEcgStart() : p.buildEcgStop();
    const response = new Promise((resolve) => {
      this.pmdWaiter = { opcode: request[0], resolve };
    });
    try {
      await this._op(() => (control.writeValueWithResponse
        ? control.writeValueWithResponse(request)
        : control.writeValue(request)));
      const resp = await withTimeout(response, PMD_TIMEOUT_MS, on ? 'ECG start' : 'ECG stop');
      this.emit('log', `ECG ${on ? 'start' : 'stop'}: sensor answered "${resp.statusText}"`);
      if (resp.status !== p.PMD_STATUS_OK && resp.status !== p.PMD_STATUS_ALREADY_IN_STATE) {
        throw new Error(`sensor answered "${resp.statusText}"`);
      }
      this._setEcgOn(on);
    } finally {
      this.pmdWaiter = null;
    }
  }

  _setEcgOn(on) {
    if (this.ecgOn === on) return;
    this.ecgOn = on;
    this.emit('ecgStreaming', on);
  }

  async _handleLinkLost() {
    // Only a drop of an established link starts the reconnect loop. While
    // connecting or reconnecting, the pending GATT calls fail on their own.
    if (this.state !== LinkState.CONNECTED) return;
    const gen = ++this.generation;
    clearInterval(this.batteryTimer);
    this._setEcgOn(false);
    this.emit('log', 'Link lost');
    this._setState(LinkState.RECONNECTING, this.device?.name ?? '');

    for (let attempt = 1; attempt <= RECONNECT_ATTEMPTS; attempt++) {
      await sleep(Math.min(1000 * attempt, 5000));
      if (gen !== this.generation) return;
      try {
        this.emit('log', `Reconnect attempt ${attempt} of ${RECONNECT_ATTEMPTS}`);
        await this._open(gen);
        return;
      } catch (err) {
        if (gen !== this.generation) return;
        this.emit('log', `Reconnect failed: ${describe(err)}`);
        try { this.device.gatt.disconnect(); } catch { /* not connected */ }
      }
    }
    if (gen !== this.generation) return;
    this.generation++;
    this._setState(LinkState.DISCONNECTED, '');
    this.emit('message', 'Connection lost. The sensor did not come back - check the strap and connect again.');
  }
}

// --------------------------------------------------------------------------
// Simulator
// --------------------------------------------------------------------------

/** [offset from R peak in s, amplitude in uV, width in s] for P, Q, R, S, T */
const WAVES = [
  [-0.19, 110, 0.026],
  [-0.032, -90, 0.010],
  [0, 1050, 0.011],
  [0.030, -260, 0.012],
  [0.27, 290, 0.055],
];
const FRAME_SAMPLES = 73;

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Synthetic Polar H10: heart rate notifications once per second with RR
 * intervals, ECG frames of 73 samples at 130 Hz - with baseline wander, mains
 * hum and an occasional missed beat so filter and artifact handling have work.
 */
export class SimulatedSource extends Emitter {
  constructor({ prefillS = 0, seed = 7 } = {}) {
    super();
    this.kind = 'demo';
    this.deviceId = 'demo';
    this.state = LinkState.DISCONNECTED;
    this.prefillS = prefillS;
    this.random = mulberry32(seed);
    this.ecgWanted = true;
    this.ecgOn = false;
    this.timer = null;
  }

  gauss(sd) {
    const u = Math.max(this.random(), 1e-12);
    return sd * Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * this.random());
  }

  async connect() {
    if (this.state !== LinkState.DISCONNECTED) return;
    this.state = LinkState.CONNECTING;
    this.emit('state', this.state, 'Polar H10 DEMO');
    await sleep(350);
    if (this.state !== LinkState.CONNECTING) return;

    this.beats = [0.4];
    this.reportedBeats = 0;
    this.nextHrT = 1;
    this.sampleIndex = 0;
    this.beatCursor = 0;
    this.nextArtifactT = 40;
    this.origin = performance.now() / 1000 - this.prefillS;

    this.emit('info', { name: 'Polar H10 DEMO', model: 'H10', firmware: 'simulated', hasEcg: true });
    this.emit('battery', 84);
    this.state = LinkState.CONNECTED;
    this.emit('state', this.state, 'Polar H10 DEMO');
    this.ecgOn = this.ecgWanted;
    this.emit('ecgStreaming', this.ecgOn);
    this.tick();
    this.timer = setInterval(() => this.tick(), 40);
  }

  async disconnect() {
    clearInterval(this.timer);
    if (this.state === LinkState.DISCONNECTED) return;
    this.state = LinkState.DISCONNECTED;
    if (this.ecgOn) {
      this.ecgOn = false;
      this.emit('ecgStreaming', false);
    }
    this.emit('state', this.state, '');
  }

  async setEcgEnabled(enabled) {
    this.ecgWanted = enabled;
    if (this.state !== LinkState.CONNECTED || this.ecgOn === enabled) return;
    this.ecgOn = enabled;
    this.emit('ecgStreaming', enabled);
  }

  heartRateAt(t) {
    return 61 + 9 * Math.sin((2 * Math.PI * t) / 95) + 4 * Math.sin((2 * Math.PI * t) / 23);
  }

  extendBeats(until) {
    const beats = this.beats;
    while (beats[beats.length - 1] < until) {
      const t = beats[beats.length - 1];
      let rr = 60 / this.heartRateAt(t);
      rr += 0.055 * Math.sin(2 * Math.PI * 0.24 * t); // respiratory sinus arrhythmia
      rr += this.gauss(0.014);
      beats.push(t + Math.max(rr, 0.33));
    }
  }

  ecgAt(t, firstBeat) {
    let v = 0;
    const beats = this.beats;
    for (let k = firstBeat; k < beats.length && beats[k] < t + 0.6; k++) {
      for (const [offset, amp, width] of WAVES) {
        const d = (t - beats[k] - offset) / width;
        if (d > -6 && d < 6) v += amp * Math.exp(-0.5 * d * d);
      }
    }
    v += 90 * Math.sin(2 * Math.PI * 0.21 * t) + 40 * Math.sin(2 * Math.PI * 0.05 * t + 1); // baseline wander
    v += 14 * Math.sin(2 * Math.PI * 50 * t);                                               // mains hum
    return v + this.gauss(9);
  }

  tick() {
    const target = performance.now() / 1000 - this.origin;
    this.extendBeats(target + 1.5);
    const fs = p.ECG_SAMPLE_RATE_HZ;

    const endIndex = Math.floor(target * fs);
    if (this.ecgOn) {
      let beat = this.beatCursor;
      while (endIndex - this.sampleIndex >= FRAME_SAMPLES) {
        const samples = new Int32Array(FRAME_SAMPLES);
        const tStart = this.sampleIndex / fs;
        while (beat < this.beats.length && this.beats[beat] < tStart - 0.6) beat++;
        for (let i = 0; i < FRAME_SAMPLES; i++) {
          samples[i] = Math.round(this.ecgAt((this.sampleIndex + i) / fs, beat));
        }
        this.beatCursor = beat;
        this.sampleIndex += FRAME_SAMPLES;
        const tLast = this.sampleIndex / fs;
        this.emit('ecg', { timestampNs: BigInt(Math.round(tLast * 1e9)) + 1n, samples }, this.origin + tLast);
      }
    } else {
      this.sampleIndex = endIndex;
    }

    while (this.nextHrT <= target) {
      const t = this.nextHrT;
      this.nextHrT += 1;
      const beats = this.beats;
      let done = this.reportedBeats;
      while (done < beats.length && beats[done] <= t) done++;
      const rr = [];
      for (let i = Math.max(this.reportedBeats, 1); i < done; i++) rr.push(1000 * (beats[i] - beats[i - 1]));
      this.reportedBeats = done;
      if (rr.length && t >= this.nextArtifactT) {
        // Now and then the strap misses a beat: two intervals arrive as one.
        this.nextArtifactT = t + 70 + 60 * this.random();
        rr[rr.length - 1] *= 2;
      }
      const from = Math.max(0, done - 6);
      const bpm = done - from > 1 ? Math.round((60 * (done - 1 - from)) / (beats[done - 1] - beats[from])) : 0;
      const quantised = rr.map((x) => Math.round(x * 1.024) / 1.024); // sensor resolution is 1/1024 s
      this.emit('hr', { bpm, rr: quantised, contact: true, energyKj: null }, this.origin + t);
    }
  }
}
