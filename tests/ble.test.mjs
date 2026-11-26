// Drives BleSource against a fake Web Bluetooth device that behaves like a Polar
// strap: one GATT operation at a time, PMD control point answering by indication.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import * as p from '../js/protocol.js';
import { BleSource, LinkState } from '../js/sources.js';

const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));

class FakeCharacteristic extends EventTarget {
  constructor(device, { read, write } = {}) {
    super();
    this.device = device;
    this.read = read;
    this.write = write;
    this.value = null;
    this.notifying = false;
  }

  async _exclusive(fn) {
    if (!this.device.gatt.connected) throw new Error('GATT Server is disconnected');
    if (this.device.busy) throw new Error('GATT operation already in progress');
    this.device.busy = true;
    await tick(1);
    this.device.busy = false;
    return fn();
  }

  readValue() {
    return this._exclusive(() => {
      this.value = new DataView(Uint8Array.from(this.read()).buffer);
      return this.value;
    });
  }

  startNotifications() {
    return this._exclusive(() => {
      if (this.failNotify) throw Object.assign(new Error('GATT operation not permitted.'), { name: 'NotSupportedError' });
      this.notifying = true;
      return this;
    });
  }

  writeValueWithResponse(data) {
    return this._exclusive(() => this.write([...new Uint8Array(data.buffer ?? data)]));
  }

  push(bytes) {
    if (!this.notifying) return;
    this.value = new DataView(Uint8Array.from(bytes).buffer);
    this.dispatchEvent(new Event('characteristicvaluechanged'));
  }
}

class FakeStrap extends EventTarget {
  constructor({ name = 'Polar H10 12345678', ecg = true, startStatus = 0x00, ecgNotifyFails = false } = {}) {
    super();
    this.name = name;
    this.id = 'fake-id';
    this.busy = false;
    this.writes = [];
    this.connects = 0;
    this.startStatus = startStatus;
    this.ecgNotifyFails = ecgNotifyFails;
    this.hasPmd = ecg;
    const device = this;
    this.gatt = {
      connected: false,
      async connect() {
        await tick(1);
        device.connects++;
        device._build();
        this.connected = true;
        return this;
      },
      disconnect() {
        if (!this.connected) return;
        this.connected = false;
        device.dispatchEvent(new Event('gattserverdisconnected'));
      },
      async getPrimaryService(uuid) {
        const service = device.services[uuid];
        if (!service) throw new Error(`No Services matching UUID ${uuid}`);
        return { getCharacteristic: async (c) => service[c] ?? Promise.reject(new Error(`No characteristic ${c}`)) };
      },
    };
  }

  _build() {
    // Fresh characteristic objects on every connection, like a real browser.
    this.hr = new FakeCharacteristic(this);
    this.ecgData = new FakeCharacteristic(this);
    this.control = new FakeCharacteristic(this, {
      read: () => [0x0f, 0x05, 0x00],
      write: (bytes) => {
        this.writes.push(bytes);
        const status = bytes[0] === p.PMD_OP_START ? this.startStatus : 0x00;
        setTimeout(() => this.control.push([0xf0, bytes[0], bytes[1], status, 0x00]), 2);
      },
    });
    this.control.failNotify = this.ecgNotifyFails;
    this.services = {
      [p.HR_SERVICE]: { [p.HR_MEASUREMENT]: this.hr },
      [p.BATTERY_SERVICE]: { [p.BATTERY_LEVEL]: new FakeCharacteristic(this, { read: () => [77] }) },
      [p.DEVICE_INFO_SERVICE]: {
        [p.MODEL_NUMBER]: new FakeCharacteristic(this, { read: () => [...Buffer.from('H10\0')] }),
        [p.FIRMWARE_REVISION]: new FakeCharacteristic(this, { read: () => [...Buffer.from('5.0.0')] }),
      },
    };
    if (this.hasPmd) this.services[p.PMD_SERVICE] = { [p.PMD_CONTROL]: this.control, [p.PMD_DATA]: this.ecgData };
  }

  /** The radio link drops without anybody asking for it. */
  dropLink() {
    this.gatt.disconnect();
  }
}

function setup(options) {
  const strap = new FakeStrap(options);
  navigator.bluetooth = { requestDevice: async () => strap };
  const source = new BleSource();
  const log = [];
  for (const type of ['state', 'info', 'battery', 'hr', 'ecg', 'ecgStreaming', 'message']) {
    source.on(type, (...args) => log.push([type, ...args]));
  }
  const of = (type) => log.filter((e) => e[0] === type);
  return { strap, source, log, of };
}

test('H10: connects, reads sensor info and starts the ECG stream', async () => {
  const { strap, source, of } = setup();
  await source.connect();

  assert.deepEqual(of('state').map((e) => e[1]), [LinkState.CONNECTING, LinkState.CONNECTED]);
  assert.deepEqual(of('info')[0][1], { name: 'Polar H10 12345678', model: 'H10', firmware: '5.0.0', hasEcg: true });
  assert.deepEqual(of('battery')[0], ['battery', 77]);
  assert.deepEqual(of('ecgStreaming').map((e) => e[1]), [true]);
  assert.deepEqual(strap.writes, [[0x02, 0x00, 0x00, 0x01, 0x82, 0x00, 0x01, 0x01, 0x0e, 0x00]]);
  assert.equal(of('message').length, 0);

  strap.hr.push([0x10, 61, 0x00, 0x04]);
  strap.ecgData.push([0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0x10, 0x00, 0x00, 0xff, 0xff, 0xff]);
  assert.equal(of('hr')[0][1].bpm, 61);
  assert.deepEqual(of('hr')[0][1].rr, [1000]);
  assert.equal(typeof of('hr')[0][2], 'number');
  assert.deepEqual([...of('ecg')[0][1].samples], [16, -1]);

  await source.disconnect();
  assert.deepEqual(strap.writes.at(-1), [0x03, 0x00]); // stream stopped before hanging up
  assert.equal(source.state, LinkState.DISCONNECTED);
  assert.equal(strap.gatt.connected, false);
  assert.deepEqual(of('ecgStreaming').map((e) => e[1]), [true, false]);
});

test('H10: a stream that is already running counts as started', async () => {
  const { source, of } = setup({ startStatus: p.PMD_STATUS_ALREADY_IN_STATE });
  await source.connect();
  assert.deepEqual(of('ecgStreaming').map((e) => e[1]), [true]);
  assert.equal(of('message').length, 0);
  await source.disconnect();
});

test('H10: a refused ECG start is reported and heart rate keeps working', async () => {
  const { strap, source, of } = setup({ startStatus: 0x0d });
  await source.connect();
  assert.equal(source.state, LinkState.CONNECTED);
  assert.equal(of('ecgStreaming').length, 0);
  assert.match(of('message')[0][1], /device in charger/);
  strap.hr.push([0x00, 70]);
  assert.equal(of('hr').length, 1);
  await source.disconnect();
});

test('H10: if the ECG channel cannot be opened, heart rate still connects', async () => {
  const { strap, source, of } = setup({ ecgNotifyFails: true });
  await source.connect();
  assert.equal(source.state, LinkState.CONNECTED);
  assert.equal(of('info')[0][1].hasEcg, false);
  assert.match(of('message')[0][1], /ECG channel could not be opened: NotSupportedError/);
  assert.deepEqual(strap.writes, []);
  strap.hr.push([0x00, 66]);
  assert.equal(of('hr')[0][1].bpm, 66);
  await source.disconnect();
});

test('a failed connection names the error and hints at a busy strap', async () => {
  const { strap, source, of } = setup();
  strap.gatt.connect = async () => { throw Object.assign(new Error('Connection attempt failed.'), { name: 'NetworkError' }); };
  await source.connect();
  assert.equal(source.state, LinkState.DISCONNECTED);
  assert.match(of('message')[0][1], /NetworkError: Connection attempt failed\..*still connected to another device/);
});

test('H9: no PMD service means heart rate only, no ECG request', async () => {
  const { strap, source, of } = setup({ name: 'Polar H9 ABCDEF12', ecg: false });
  await source.connect();
  assert.equal(of('info')[0][1].hasEcg, false);
  assert.equal(source.state, LinkState.CONNECTED);
  assert.deepEqual(strap.writes, []);
  await source.setEcgEnabled(true);
  assert.deepEqual(strap.writes, []);
  await source.disconnect();
});

test('ECG can be switched off and on while connected', async () => {
  const { strap, source, of } = setup();
  await source.connect();
  await source.setEcgEnabled(false);
  await source.setEcgEnabled(true);
  assert.deepEqual(strap.writes.map((w) => w[0]), [p.PMD_OP_START, p.PMD_OP_STOP, p.PMD_OP_START]);
  assert.deepEqual(of('ecgStreaming').map((e) => e[1]), [true, false, true]);
  await source.disconnect();
});

test('a dropped link is re-established and the ECG stream restarted', async () => {
  const { strap, source, of } = setup();
  await source.connect();
  strap.dropLink();
  assert.equal(source.state, LinkState.RECONNECTING);
  await tick(1300);

  assert.equal(strap.connects, 2);
  assert.deepEqual(of('state').map((e) => e[1]),
    [LinkState.CONNECTING, LinkState.CONNECTED, LinkState.RECONNECTING, LinkState.CONNECTED]);
  assert.deepEqual(of('ecgStreaming').map((e) => e[1]), [true, false, true]);
  strap.hr.push([0x00, 64]);       // the new characteristic objects are wired up
  assert.equal(of('hr').at(-1)[1].bpm, 64);
  await source.disconnect();
});

test('disconnecting on purpose does not trigger a reconnect', async () => {
  const { strap, source, of } = setup();
  await source.connect();
  await source.disconnect();
  await tick(1300);
  assert.equal(strap.connects, 1);
  assert.equal(of('state').at(-1)[1], LinkState.DISCONNECTED);
});

test('cancelling the device chooser is silent', async () => {
  const source = new BleSource();
  const messages = [];
  source.on('message', (m) => messages.push(m));
  navigator.bluetooth = {
    requestDevice: async () => { throw Object.assign(new Error('User cancelled'), { name: 'NotFoundError' }); },
  };
  await source.connect();
  assert.equal(source.state, LinkState.DISCONNECTED);
  assert.deepEqual(messages, []);
});

test('the chooser is requested first, even if the browser claims Bluetooth is unavailable', async () => {
  // Chrome answered getAvailability() with false on a PC whose adapter worked;
  // a check in front of requestDevice() locked the user out.
  const { source, of } = setup();
  let asked = 0;
  const request = navigator.bluetooth.requestDevice;
  navigator.bluetooth.requestDevice = (...args) => { asked++; return request(...args); };
  navigator.bluetooth.getAvailability = async () => false;
  await source.connect();
  assert.equal(asked, 1);
  assert.equal(source.state, LinkState.CONNECTED);
  assert.equal(of('message').length, 0);
  await source.disconnect();
});

test('a browser without usable Bluetooth gets a message that says so', async () => {
  const source = new BleSource();
  const messages = [];
  source.on('message', (m) => messages.push(m));
  navigator.bluetooth = {
    requestDevice: async () => { throw Object.assign(new Error('Bluetooth adapter not available.'), { name: 'NotFoundError' }); },
    getAvailability: async () => false,
  };
  await source.connect();
  assert.match(messages[0], /NotFoundError: Bluetooth adapter not available\..*switched on/);
});
