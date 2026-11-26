// In-memory recording of one measurement session.
//
// All times are seconds since the first sample of the session, taken from the
// clock value that came with the Bluetooth notification.

import { EcgDisplayFilter } from './dsp.js';
import { computeHrv, flagArtifacts, successivePairs } from './hrv.js';
import { ECG_SAMPLE_RATE_HZ } from './protocol.js';

export const MAINS_HZ = 50;
/** Longest hole in the ECG stream that is padded to keep the time axis true. */
const MAX_ECG_GAP_S = 10;

// When the ECG stream starts, the H10's amplifier needs a moment: the first
// samples sit at the rail (about 20 mV) and decay to the baseline over two to
// three seconds. That is not heart signal, so the filtered trace leaves it out.
const SETTLE_WINDOW_S = 0.5;   // judged over this much signal
const SETTLE_MAX_MEAN_UV = 1000;
const SETTLE_MAX_RANGE_UV = 4000;
const SETTLE_TIMEOUT_S = 6;    // give up waiting after this long

/** Append-only typed array with amortised O(1) growth. */
export class GrowArray {
  constructor(Type, capacity = 1024) {
    this.Type = Type;
    this.buf = new Type(capacity);
    this.length = 0;
  }

  get data() {
    return this.buf.subarray(0, this.length);
  }

  _reserve(extra) {
    const need = this.length + extra;
    if (need <= this.buf.length) return;
    const grown = new this.Type(Math.max(need, this.buf.length * 2));
    grown.set(this.buf.subarray(0, this.length));
    this.buf = grown;
  }

  push(value) {
    this._reserve(1);
    this.buf[this.length++] = value;
  }

  extend(values) {
    this._reserve(values.length);
    this.buf.set(values, this.length);
    this.length += values.length;
  }

  fill(value, count) {
    this._reserve(count);
    this.buf.fill(value, this.length, this.length + count);
    this.length += count;
  }

  clear() {
    this.length = 0;
  }
}

/** First index whose value is >= x in an ascending array. */
export function lowerBound(arr, x, n = arr.length) {
  let lo = 0;
  let hi = n;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid] < x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export class Session {
  constructor() {
    this.fs = ECG_SAMPLE_RATE_HZ;
    this.filter = new EcgDisplayFilter(this.fs, { mainsHz: MAINS_HZ });
    this.hrT = new GrowArray(Float64Array);
    this.hrBpm = new GrowArray(Float32Array);
    this.rrT = new GrowArray(Float64Array);
    this.rrMs = new GrowArray(Float32Array);
    this.rrFlag = new GrowArray(Uint8Array);
    this.ecgRaw = new GrowArray(Float32Array, 8192);      // microvolts, NaN where data is missing
    this.ecgFiltered = new GrowArray(Float32Array, 8192);
    this.reset();
  }

  reset() {
    for (const a of [this.hrT, this.hrBpm, this.rrT, this.rrMs, this.rrFlag, this.ecgRaw, this.ecgFiltered]) a.clear();
    this.filter.reset();
    this.startedAt = null;   // Date of the first sample
    this.t0 = null;          // clock value of session start
    this.ecgT0 = null;       // session time of ECG sample 0
    this.ecgLostSamples = 0;
    this.lastEcgTs = 0n;
    this.ecgInterrupted = false;
    this.ecgSettling = false;
    this.settleSeen = 0;
    this.settleWindow = [];
    this.lastBeatT = -1e9;
    this.contact = null;
    this.hrSum = 0;
    this.hrMin = Infinity;
    this.hrMax = -Infinity;
    this.nArtifacts = 0;
  }

  get isEmpty() {
    return this.hrT.length === 0 && this.ecgRaw.length === 0;
  }

  _rel(clock) {
    if (this.t0 === null) {
      this.t0 = clock;
      this.startedAt = new Date();
    }
    return clock - this.t0;
  }

  /** Session time for a clock value (0 before the first sample). */
  now(clock) {
    return this.t0 === null ? 0 : Math.max(0, clock - this.t0);
  }

  get durationS() {
    let end = this.hrT.length ? this.hrT.buf[this.hrT.length - 1] : 0;
    if (this.ecgT0 !== null) end = Math.max(end, this.ecgT0 + this.ecgRaw.length / this.fs);
    return end;
  }

  // ------------------------------------------------------------ heart rate
  addHeartRate(m, clock) {
    const t = this._rel(clock);
    this.contact = m.contact;
    if (m.bpm > 0) {
      this.hrT.push(t);
      this.hrBpm.push(m.bpm);
      this.hrSum += m.bpm;
      this.hrMin = Math.min(this.hrMin, m.bpm);
      this.hrMax = Math.max(this.hrMax, m.bpm);
    }
    const rr = m.rr;
    if (!rr.length) return;

    // The notification arrives right after its last beat; earlier beats of the
    // same packet are placed backwards from there. Never step back in time.
    let after = 0;
    const beatT = new Array(rr.length);
    for (let i = rr.length - 1; i >= 0; i--) {
      beatT[i] = t - after / 1000;
      after += rr[i];
    }
    for (let i = 0; i < rr.length; i++) {
      this.lastBeatT = Math.max(beatT[i], this.lastBeatT + 1e-3);
      this.rrT.push(this.lastBeatT);
      this.rrMs.push(rr[i]);
      this.rrFlag.push(0);
    }
    this._reflagTail();
  }

  /** Re-evaluate the newest intervals now that they have neighbours on both sides. */
  _reflagTail(tail = 16, context = 8) {
    const n = this.rrMs.length;
    const start = Math.max(0, n - tail);
    const ctx = Math.max(0, start - context);
    const flags = flagArtifacts(this.rrMs.buf.subarray(ctx, n));
    for (let i = start; i < n; i++) {
      const f = flags[i - ctx];
      this.nArtifacts += f - this.rrFlag.buf[i];
      this.rrFlag.buf[i] = f;
    }
  }

  hrSummary() {
    const n = this.hrBpm.length;
    if (!n) return null;
    return { current: this.hrBpm.buf[n - 1], mean: this.hrSum / n, min: this.hrMin, max: this.hrMax };
  }

  /** {t, rr, flags} restricted to the last `windowS` seconds before `now` (null = whole session). */
  rrWindow(windowS, now) {
    const n = this.rrT.length;
    let i = 0;
    if (windowS != null && n) {
      const end = now ?? this.rrT.buf[n - 1];
      i = lowerBound(this.rrT.buf, end - windowS, n);
    }
    return {
      t: this.rrT.buf.subarray(i, n),
      rr: this.rrMs.buf.subarray(i, n),
      flags: this.rrFlag.buf.subarray(i, n),
    };
  }

  hrv(windowS, now) {
    const w = this.rrWindow(windowS, now);
    return computeHrv(w.rr, w.flags);
  }

  poincare(windowS, now) {
    const w = this.rrWindow(windowS, now);
    return successivePairs(w.rr, w.flags);
  }

  // ------------------------------------------------------------------- ECG
  addEcg(frame, clock) {
    const n = frame.samples.length;
    if (!n) return;
    const t = this._rel(clock);
    if (this.ecgT0 === null) {
      this.ecgT0 = Math.max(0, t - n / this.fs);
      this._beginSettling();
    }

    const ts = frame.timestampNs;
    if (this.ecgInterrupted) {
      // The stream was stopped or the link dropped in between: pad up to "now"
      // so the ECG stays aligned with the session clock.
      this.ecgInterrupted = false;
      this._padEcg(Math.floor((t - this.ecgT0) * this.fs) - n - this.ecgRaw.length, false);
      this._beginSettling();
    } else if (ts > 0n && this.lastEcgTs > 0n && ts > this.lastEcgTs) {
      // The sensor timestamps the last sample of every frame. If more time has
      // passed than this frame accounts for, notifications were lost.
      const missing = Math.round(Number(ts - this.lastEcgTs) * 1e-9 * this.fs) - n;
      if (missing >= 3) this._padEcg(Math.min(missing, MAX_ECG_GAP_S * this.fs), true);
    }
    if (ts > 0n) this.lastEcgTs = ts;

    this.ecgRaw.extend(frame.samples);
    this.ecgFiltered.extend(this._filterEcg(frame.samples));
  }

  _beginSettling() {
    this.ecgSettling = true;
    this.settleSeen = 0;
    this.settleWindow = [];
  }

  /** Display-filtered samples; NaN while the amplifier is still settling after a stream start. */
  _filterEcg(samples) {
    let start = 0;
    if (this.ecgSettling) {
      const size = Math.round(SETTLE_WINDOW_S * this.fs);
      const win = this.settleWindow;
      for (; start < samples.length && this.ecgSettling; start++) {
        win.push(samples[start]);
        if (win.length > size) win.shift();
        this.settleSeen++;
        if (win.length < size) continue;
        let min = Infinity;
        let max = -Infinity;
        let sum = 0;
        for (const v of win) {
          if (v < min) min = v;
          if (v > max) max = v;
          sum += v;
        }
        const calm = Math.abs(sum / size) < SETTLE_MAX_MEAN_UV && max - min < SETTLE_MAX_RANGE_UV;
        if (calm || this.settleSeen >= SETTLE_TIMEOUT_S * this.fs) {
          this.ecgSettling = false;
          this.filter.reset();
        }
      }
    }
    const out = new Float32Array(samples.length).fill(NaN, 0, start);
    if (start < samples.length) out.set(this.filter.process(samples.subarray(start)), start);
    return out;
  }

  _padEcg(missing, lost) {
    if (missing <= 0) return;
    this.ecgRaw.fill(NaN, missing);
    this.ecgFiltered.fill(NaN, missing);
    this.filter.reset();
    if (lost) this.ecgLostSamples += missing;
  }

  /** Call when the stream stops; the next frame then starts a fresh segment. */
  markEcgInterrupted() {
    if (this.ecgRaw.length) this.ecgInterrupted = true;
    this.lastEcgTs = 0n;
    this.filter.reset();
  }
}
