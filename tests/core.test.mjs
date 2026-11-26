import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Biquad, EcgDisplayFilter } from '../js/dsp.js';
import { computeHrv, flagArtifacts, successivePairs } from '../js/hrv.js';
import * as p from '../js/protocol.js';
import { Session } from '../js/session.js';

const close = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) <= eps, `${a} != ${b}`);

// ------------------------------------------------------------------ protocol
test('heart rate: 8 bit value with two RR intervals', () => {
  // flags 0x16 = contact supported + detected, RR present
  const m = p.parseHeartRateMeasurement([0x16, 62, 0x00, 0x04, 0x00, 0x02]);
  assert.equal(m.bpm, 62);
  assert.deepEqual(m.rr, [1000, 500]);
  assert.equal(m.contact, true);
  assert.equal(m.energyKj, null);
});

test('heart rate: 16 bit value', () => {
  const m = p.parseHeartRateMeasurement([0x01, 0x2c, 0x01]);
  assert.equal(m.bpm, 300);
  assert.deepEqual(m.rr, []);
  assert.equal(m.contact, null);
});

test('heart rate: energy expended is skipped before the RR intervals', () => {
  // The old parser read these two energy bytes as an RR interval.
  const m = p.parseHeartRateMeasurement([0x18, 70, 0x34, 0x12, 0x00, 0x04]);
  assert.equal(m.energyKj, 0x1234);
  assert.deepEqual(m.rr, [1000]);
});

test('heart rate: contact lost', () => {
  assert.equal(p.parseHeartRateMeasurement([0x04, 0]).contact, false);
});

test('heart rate: trailing odd byte and truncated packets', () => {
  assert.deepEqual(p.parseHeartRateMeasurement([0x10, 60, 0x00, 0x04, 0xff]).rr, [1000]);
  assert.throws(() => p.parseHeartRateMeasurement([0x00]), RangeError);
  assert.throws(() => p.parseHeartRateMeasurement([0x01, 60]), RangeError);
});

test('PMD: ECG start and stop requests', () => {
  assert.deepEqual([...p.buildEcgStart()], [0x02, 0x00, 0x00, 0x01, 0x82, 0x00, 0x01, 0x01, 0x0e, 0x00]);
  assert.deepEqual([...p.buildEcgStop()], [0x03, 0x00]);
});

test('PMD: feature bitmap', () => {
  const h10 = p.parsePmdFeatures([0x0f, 0x05, 0x00]); // ECG + accelerometer
  assert.ok(h10.has(p.PMD_TYPE_ECG));
  assert.ok(h10.has(2));
  assert.equal(p.parsePmdFeatures([0x0f, 0x04]).has(p.PMD_TYPE_ECG), false);
  assert.equal(p.parsePmdFeatures([0x00, 0x01]).size, 0);
});

test('PMD: control point response', () => {
  const ok = p.parsePmdControlResponse([0xf0, 0x02, 0x00, 0x00, 0x00]);
  assert.equal(ok.opcode, p.PMD_OP_START);
  assert.equal(ok.ok, true);
  const busy = p.parsePmdControlResponse([0xf0, 0x02, 0x00, 0x06, 0x00]);
  assert.equal(busy.status, p.PMD_STATUS_ALREADY_IN_STATE);
  assert.equal(busy.statusText, 'already in state');
  assert.equal(p.parsePmdControlResponse([0x0f, 0x05]), null);
});

function ecgPacket(timestampNs, values) {
  const bytes = new Uint8Array(10 + values.length * 3);
  const dv = new DataView(bytes.buffer);
  dv.setBigUint64(1, timestampNs, true);
  values.forEach((v, i) => {
    const u = v & 0xffffff;
    bytes[10 + i * 3] = u & 0xff;
    bytes[11 + i * 3] = (u >> 8) & 0xff;
    bytes[12 + i * 3] = (u >> 16) & 0xff;
  });
  return bytes;
}

test('PMD: ECG frame with signed 24 bit samples', () => {
  const frame = p.parseEcgFrame(ecgPacket(599616000000000000n, [0, 1, -1, 1234, -5678, 8388607, -8388608]));
  assert.equal(frame.timestampNs, 599616000000000000n);
  assert.deepEqual([...frame.samples], [0, 1, -1, 1234, -5678, 8388607, -8388608]);
});

test('PMD: ECG frame ignores other types, encodings and trailing bytes', () => {
  const acc = ecgPacket(1n, [1, 2]);
  acc[0] = 0x02;
  assert.equal(p.parseEcgFrame(acc), null);
  const compressed = ecgPacket(1n, [1, 2]);
  compressed[9] = 0x80;
  assert.equal(p.parseEcgFrame(compressed), null);
  const odd = new Uint8Array([...ecgPacket(1n, [7]), 0xaa]);
  assert.deepEqual([...p.parseEcgFrame(odd).samples], [7]);
  assert.equal(p.parseEcgFrame([0, 1, 2]), null);
});

test('PMD: accepts a DataView with an offset, as Web Bluetooth delivers it', () => {
  const packet = ecgPacket(5n, [-42]);
  const padded = new Uint8Array(packet.length + 4);
  padded.set(packet, 4);
  const frame = p.parseEcgFrame(new DataView(padded.buffer, 4));
  assert.equal(frame.timestampNs, 5n);
  assert.deepEqual([...frame.samples], [-42]);
});

// ----------------------------------------------------------------------- HRV
test('artifacts: missed and extra beats are flagged, breathing variation is not', () => {
  const rr = [];
  for (let i = 0; i < 60; i++) rr.push(1000 + 80 * Math.sin(i / 2));
  assert.equal(flagArtifacts(rr).reduce((s, f) => s + f, 0), 0);

  rr[20] = 2000;  // missed beat
  rr[40] = 480;   // extra detection
  rr[50] = 150;   // implausible
  const flags = flagArtifacts(rr);
  assert.deepEqual([20, 40, 50].map((i) => flags[i]), [1, 1, 1]);
  assert.equal(flags.reduce((s, f) => s + f, 0), 3);
});

test('artifacts: a steady change of heart rate is not an artifact', () => {
  const rr = Array.from({ length: 40 }, (_, i) => 1200 - 12 * i); // 50 -> 82 bpm
  assert.equal(flagArtifacts(rr).reduce((s, f) => s + f, 0), 0);
});

test('HRV: hand-checked values', () => {
  const rr = [800, 850, 790, 860, 810, 870, 800, 840, 795, 855, 805, 845];
  const m = computeHrv(rr, new Uint8Array(rr.length));
  const mean = rr.reduce((s, v) => s + v, 0) / rr.length;
  const diffs = rr.slice(1).map((v, i) => v - rr[i]);
  const rmssd = Math.sqrt(diffs.reduce((s, d) => s + d * d, 0) / diffs.length);
  const sdnn = Math.sqrt(rr.reduce((s, v) => s + (v - mean) ** 2, 0) / (rr.length - 1));
  close(m.meanRr, mean);
  close(m.rmssd, rmssd);
  close(m.sdnn, sdnn);
  close(m.meanHr, 60000 / mean);
  close(m.pnn50, (100 * diffs.filter((d) => Math.abs(d) > 50).length) / diffs.length);
  // SD1^2 + SD2^2 = 2 SDNN^2 by construction
  close(m.sd1 ** 2 + m.sd2 ** 2, 2 * sdnn ** 2, 1e-6);
  assert.equal(m.nArtifacts, 0);
});

test('HRV: one missed beat does not move RMSSD', () => {
  const clean = Array.from({ length: 120 }, (_, i) => 1000 + 40 * Math.sin(i / 3));
  const dirty = clean.slice();
  dirty[60] = 2000;
  const a = computeHrv(clean);
  const b = computeHrv(dirty);
  assert.equal(b.nArtifacts, 1);
  assert.ok(Math.abs(a.rmssd - b.rmssd) < 0.5, `${a.rmssd} vs ${b.rmssd}`);
  // The naive calculation of the old version, for comparison:
  const naive = Math.sqrt(dirty.slice(1).reduce((s, v, i) => s + (v - dirty[i]) ** 2, 0) / (dirty.length - 1));
  assert.ok(naive > 5 * a.rmssd);
});

test('HRV: differences never bridge a removed interval', () => {
  const [a, b] = successivePairs([1000, 1010, 2000, 1020, 1030], [0, 0, 1, 0, 0]);
  assert.deepEqual(a, [1000, 1020]);
  assert.deepEqual(b, [1010, 1030]);
});

test('HRV: too little data gives no result', () => {
  assert.equal(computeHrv([800, 810, 805]), null);
  assert.equal(computeHrv([]), null);
});

// ----------------------------------------------------------------------- DSP
function gainAt(makeFilter, fs, hz) {
  const filter = makeFilter();
  let peak = 0;
  const n = fs * 20;
  for (let i = 0; i < n; i++) {
    const y = filter.step(Math.sin((2 * Math.PI * hz * i) / fs));
    if (i > n / 2) peak = Math.max(peak, Math.abs(y));
  }
  return peak;
}

test('filters: high-pass removes drift, notch removes mains, heartbeat band passes', () => {
  const fs = 130;
  assert.ok(gainAt(() => Biquad.highpass(fs, 0.5), fs, 0.05) < 0.02);
  close(gainAt(() => Biquad.highpass(fs, 0.5), fs, 10), 1, 0.01);
  assert.ok(gainAt(() => Biquad.notch(fs, 50), fs, 50) < 0.01);
  close(gainAt(() => Biquad.notch(fs, 50), fs, 10), 1, 0.02);
});

test('filters: a constant offset produces no start-up transient', () => {
  const filter = new EcgDisplayFilter(130);
  const out = filter.process(new Float32Array(200).fill(5000));
  assert.ok(out.every((v) => Math.abs(v) < 1e-3));
});

// ------------------------------------------------------------------- session
const hr = (bpm, rr) => ({ bpm, rr, contact: true, energyKj: null });
const frameOf = (n, timestampNs, value = 100) => ({ timestampNs, samples: new Int32Array(n).fill(value) });

test('session: beat times are placed backwards from the arrival time', () => {
  const s = new Session();
  s.addHeartRate(hr(60, []), 100);            // session starts at clock 100
  s.addHeartRate(hr(60, [1000, 900]), 103);
  assert.deepEqual([...s.rrT.data], [2.1, 3]);
  assert.deepEqual([...s.rrMs.data], [1000, 900]);
  assert.deepEqual(s.hrSummary(), { current: 60, mean: 60, min: 60, max: 60 });
});

test('session: zero heart rate (no contact) is not recorded', () => {
  const s = new Session();
  s.addHeartRate({ bpm: 0, rr: [], contact: false, energyKj: null }, 1);
  assert.equal(s.hrSummary(), null);
  assert.equal(s.contact, false);
});

test('session: artifacts are counted and excluded from HRV', () => {
  const s = new Session();
  let clock = 0;
  for (let i = 0; i < 80; i++) {
    const rr = i === 40 ? 2000 : 1000 + 30 * Math.sin(i / 2);
    clock += rr / 1000;
    s.addHeartRate(hr(60, [rr]), clock);
  }
  assert.equal(s.nArtifacts, 1);
  assert.equal(s.rrFlag.data[40], 1);
  const m = s.hrv(null);
  assert.equal(m.nArtifacts, 1);
  assert.ok(m.rmssd < 40);
  // A window only covers its own beats.
  const recent = s.hrv(20);
  assert.ok(recent.nIntervals <= 21 && recent.nArtifacts === 0);
});

test('session: lost ECG packets become a gap of the right length', () => {
  const s = new Session();
  const frameNs = BigInt(Math.round((73 / 130) * 1e9));
  s.addEcg(frameOf(73, 1000n * frameNs), 1);
  s.addEcg(frameOf(73, 1001n * frameNs), 1.56);
  s.addEcg(frameOf(73, 1003n * frameNs), 2.68); // one packet missing
  assert.equal(s.ecgRaw.length, 4 * 73);
  assert.equal(s.ecgLostSamples, 73);
  assert.ok(Number.isNaN(s.ecgRaw.data[2 * 73]));
  assert.equal(s.ecgRaw.data[3 * 73], 100);
  assert.ok(Number.isNaN(s.ecgFiltered.data[2 * 73 + 5]));
});

test('session: sensor clock running slightly off 130 Hz is not a gap', () => {
  const s = new Session();
  const frameNs = BigInt(Math.round((73 / 130.5) * 1e9));
  for (let i = 0; i < 200; i++) s.addEcg(frameOf(73, BigInt(1000 + i) * frameNs), 1 + i * 0.56);
  assert.equal(s.ecgLostSamples, 0);
  assert.equal(s.ecgRaw.length, 200 * 73);
});

test('session: restarting the stream keeps the ECG aligned with the clock', () => {
  const s = new Session();
  s.addEcg(frameOf(130, 1_000_000_000n), 10);     // first second of ECG, session starts here
  s.markEcgInterrupted();
  s.addEcg(frameOf(130, 99n), 15);                // arrives 5 s later; unrelated sensor timestamp
  assert.equal(s.ecgLostSamples, 0);              // a deliberate pause is not "lost in transmission"
  assert.equal(s.ecgRaw.length, 5 * 130);         // the newest sample sits at session time 5 s
  assert.ok(Number.isNaN(s.ecgRaw.data[300]));
  assert.equal(s.ecgRaw.data[4 * 130], 100);
});

test('session: the amplifier settling after a stream start is kept out of the filtered ECG', () => {
  // What a real H10 sends at stream start: pinned at the rail, then decaying over ~3 s.
  const fs = 130;
  const raw = new Int32Array(8 * fs);
  for (let i = 0; i < raw.length; i++) {
    const t = i / fs;
    const transient = Math.min(20330, 20330 * Math.exp(-(t - 0.25) / 0.75));
    const beat = 900 * Math.exp(-0.5 * (((t % 1) - 0.5) / 0.012) ** 2);
    raw[i] = Math.round(transient + beat);
  }
  const s = new Session();
  for (let i = 0; i < raw.length; i += 73) s.addEcg({ timestampNs: 0n, samples: raw.subarray(i, i + 73) }, 1 + i / fs);

  const filtered = s.ecgFiltered.data;
  const firstShown = filtered.findIndex((v) => !Number.isNaN(v));
  assert.equal(s.ecgSettling, false);
  assert.ok(firstShown > 2 * fs && firstShown < 4.5 * fs, `trace starts after ${(firstShown / fs).toFixed(2)} s`);
  assert.equal(s.ecgRaw.data[0], 20330);                       // the raw recording is untouched
  const shown = [...filtered.slice(firstShown)];
  assert.ok(Math.max(...shown.map(Math.abs)) < 1500, 'no trace of the transient in what is drawn');
  assert.ok(Math.max(...shown.slice(fs)) > 600, 'beats are still there');
});

test('session: a clean stream is shown after half a second', () => {
  const s = new Session();
  s.addEcg(frameOf(73, 0n, 50), 1);
  s.addEcg(frameOf(73, 0n, 50), 1.56);
  const firstShown = s.ecgFiltered.data.findIndex((v) => !Number.isNaN(v));
  assert.equal(firstShown, 65);
  assert.equal(s.ecgSettling, false);
});

test('session: reset clears everything', () => {
  const s = new Session();
  s.addHeartRate(hr(70, [850]), 5);
  s.addEcg(frameOf(73, 1n), 5);
  s.reset();
  assert.ok(s.isEmpty);
  assert.equal(s.durationS, 0);
  assert.equal(s.hrSummary(), null);
});
