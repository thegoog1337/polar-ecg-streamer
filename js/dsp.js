// Small streaming filters for the ECG display.

/** Direct-form-I second order section with persistent state. */
export class Biquad {
  constructor(b, a) {
    const a0 = a[0];
    this.b0 = b[0] / a0; this.b1 = b[1] / a0; this.b2 = b[2] / a0;
    this.a1 = a[1] / a0; this.a2 = a[2] / a0;
    this.dcGain = (this.b0 + this.b1 + this.b2) / (1 + this.a1 + this.a2);
    this.x1 = this.x2 = this.y1 = this.y2 = 0;
  }

  static highpass(fs, f0, q = Math.SQRT1_2) {
    const w0 = (2 * Math.PI * f0) / fs;
    const alpha = Math.sin(w0) / (2 * q);
    const c = Math.cos(w0);
    return new Biquad([(1 + c) / 2, -(1 + c), (1 + c) / 2], [1 + alpha, -2 * c, 1 - alpha]);
  }

  static notch(fs, f0, q = 10) {
    const w0 = (2 * Math.PI * f0) / fs;
    const alpha = Math.sin(w0) / (2 * q);
    const c = Math.cos(w0);
    return new Biquad([1, -2 * c, 1], [1 + alpha, -2 * c, 1 - alpha]);
  }

  /** Set the state as if `value` had been the input forever (no start-up transient). */
  prime(value) {
    this.x1 = this.x2 = value;
    this.y1 = this.y2 = value * this.dcGain;
  }

  step(x) {
    const y = this.b0 * x + this.b1 * this.x1 + this.b2 * this.x2 - this.a1 * this.y1 - this.a2 * this.y2;
    this.x2 = this.x1; this.x1 = x;
    this.y2 = this.y1; this.y1 = y;
    return y;
  }
}

/**
 * Baseline-wander high-pass plus mains notch, applied sample by sample.
 *
 * This is a DISPLAY filter: it keeps the trace on the baseline and removes hum.
 * Raw samples are always stored and exported untouched.
 */
export class EcgDisplayFilter {
  constructor(fs, { highpassHz = 0.5, mainsHz = 50 } = {}) {
    this.stages = [Biquad.highpass(fs, highpassHz)];
    if (mainsHz && mainsHz < fs / 2) this.stages.push(Biquad.notch(fs, mainsHz));
    this.primed = false;
  }

  reset() {
    this.primed = false;
  }

  process(samples) {
    const out = new Float32Array(samples.length);
    if (!samples.length) return out;
    if (!this.primed) {
      let value = samples[0];
      for (const stage of this.stages) {
        stage.prime(value);
        value *= stage.dcGain;
      }
      this.primed = true;
    }
    for (let i = 0; i < samples.length; i++) {
      let v = samples[i];
      for (const stage of this.stages) v = stage.step(v);
      out[i] = v;
    }
    return out;
  }
}
