// Canvas charts: live ECG, time series (heart rate / RR tachogram) and Poincare plot.
// No chart library - the ECG needs a smooth 60 fps sweep and an ECG-paper grid,
// which is simpler to draw directly than to bend a general chart library into.

import { lowerBound } from './session.js';

export const darkTheme = {
  grid: 'rgba(255,255,255,0.055)',
  gridStrong: 'rgba(255,255,255,0.12)',
  axis: 'rgba(255,255,255,0.18)',
  label: '#8f8e86',
  surface: '#1a1a19',
  hr: '#e66767',
  rr: '#3987e5',
  ecg: '#2fd39a',
  warn: '#fab219',
  ink: '#f0efec',
  font: '11px system-ui, -apple-system, "Segoe UI", Roboto, sans-serif',
};

export const printTheme = {
  grid: 'rgba(0,0,0,0.08)',
  gridStrong: 'rgba(0,0,0,0.16)',
  axis: 'rgba(0,0,0,0.35)',
  label: '#52514e',
  surface: '#ffffff',
  hr: '#d03b3b',
  rr: '#2a78d6',
  ecg: '#0b0b0b',
  warn: '#b97800',
  ink: '#0b0b0b',
  font: '11px system-ui, -apple-system, "Segoe UI", Roboto, sans-serif',
};

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

export function formatClock(seconds, withFraction = false) {
  const s = Math.max(0, seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const ss = withFraction ? sec.toFixed(2).padStart(5, '0') : String(Math.floor(sec)).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

function niceStep(raw) {
  const mag = 10 ** Math.floor(Math.log10(raw));
  const f = raw / mag;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * mag;
}

const TIME_STEPS = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200];
const timeStep = (raw) => TIME_STEPS.find((s) => s >= raw) ?? 14400;

/** Canvas that tracks its CSS size and device pixel ratio. */
class CanvasView {
  constructor(canvas, { theme = darkTheme, fixed = null } = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.theme = theme;
    this.w = 0;
    this.h = 0;
    this.dirty = true;
    if (fixed) {
      this._apply(fixed.w, fixed.h, fixed.scale ?? 2);
    } else {
      new ResizeObserver(() => this._measure()).observe(canvas);
      this._measure();
    }
  }

  _measure() {
    const rect = this.canvas.getBoundingClientRect();
    this._apply(rect.width, rect.height, window.devicePixelRatio || 1);
  }

  _apply(w, h, scale) {
    this.w = w;
    this.h = h;
    this.canvas.width = Math.max(1, Math.round(w * scale));
    this.canvas.height = Math.max(1, Math.round(h * scale));
    this.ctx.setTransform(scale, 0, 0, scale, 0, 0);
    this.dirty = true;
  }

  render() {
    if (!this.dirty || this.w < 20 || this.h < 20) return;
    this.dirty = false;
    this.ctx.clearRect(0, 0, this.w, this.h);
    this.draw();
  }
}

function showTip(tip, canvas, x, y, html) {
  if (!tip) return;
  tip.innerHTML = html;
  tip.hidden = false;
  const w = tip.offsetWidth;
  const maxX = canvas.clientWidth - w - 4;
  tip.style.left = `${clamp(x + 12 > maxX ? x - w - 12 : x + 12, 4, Math.max(4, maxX))}px`;
  tip.style.top = `${Math.max(4, y - tip.offsetHeight - 10)}px`;
}

function hLine(ctx, x0, x1, y) {
  const yy = Math.round(y) + 0.5;
  ctx.moveTo(x0, yy);
  ctx.lineTo(x1, yy);
}

function vLine(ctx, x, y0, y1) {
  const xx = Math.round(x) + 0.5;
  ctx.moveTo(xx, y0);
  ctx.lineTo(xx, y1);
}

// ---------------------------------------------------------------------------
// ECG
// ---------------------------------------------------------------------------

/**
 * Live ECG trace on an ECG-paper grid (0.2 s x 0.5 mV squares).
 *
 * Samples arrive in bursts (one Bluetooth packet = 73 samples = 0.56 s). Drawing
 * them as they come makes the trace jump twice a second, so the chart plays
 * them out against the render clock, staying a little behind the newest data.
 */
export class EcgChart extends CanvasView {
  constructor(canvas, session, tip, options) {
    super(canvas, options);
    this.session = session;
    this.tip = tip;
    this.windowS = 10;
    this.gain = 'auto';     // 'auto' or half range in mV
    this.filtered = true;
    this.paused = false;
    this.playPos = 0;       // sample index currently at the right edge (live)
    this.viewEnd = 0;       // same while paused
    this.frameDur = 0.3;    // length of the largest recent packet in seconds
    this.lastMs = 0;
    this.yLo = -0.5;
    this.yHi = 1.5;
    this.targetLo = -0.5;
    this.targetHi = 1.5;
    this.shrinkSince = null;
    this.hasRange = false;
    this.hoverX = null;
    this.pad = { l: 44, r: 10, t: 8, b: 22 };
    if (!options?.fixed) this._bindPointer();
  }

  get data() {
    return this.filtered ? this.session.ecgFiltered : this.session.ecgRaw;
  }

  noteFrame(sampleCount) {
    this.frameDur = Math.max(sampleCount / this.session.fs, this.frameDur * 0.995);
  }

  setPaused(paused) {
    if (paused === this.paused) return;
    this.paused = paused;
    this.viewEnd = this.playPos;
    this.hoverX = null;
    if (this.tip) this.tip.hidden = true;
    this.canvas.classList.toggle('is-paused', paused);
    this.dirty = true;
  }

  reset() {
    this.playPos = 0;
    this.viewEnd = 0;
    this.hasRange = false;
    this.dirty = true;
  }

  /** Advance the play-out position; call once per animation frame. */
  advance(nowMs) {
    const dt = clamp((nowMs - this.lastMs) / 1000, 0, 0.25);
    this.lastMs = nowMs;
    const fs = this.session.fs;
    const total = this.data.length;
    const target = clamp(1.25 * this.frameDur + 0.1, 0.25, 1.2);
    const lag = (total - this.playPos) / fs;

    const before = this.playPos;
    if (lag < 0 || lag > target + 1.5) {
      this.playPos = Math.max(0, total - target * fs); // far behind (tab was hidden) or data was reset
    } else {
      const rate = clamp(1 + 0.8 * (lag - target), 0.6, 1.6);
      this.playPos = Math.min(total, this.playPos + dt * fs * rate);
    }
    if (this.playPos !== before && !this.paused) this.dirty = true;
    this._updateRange(dt);
  }

  _visible() {
    const end = this.paused ? this.viewEnd : this.playPos;
    const span = this.windowS * this.session.fs;
    return { start: end - span, end, span };
  }

  _updateRange(dt) {
    const { start, end } = this._visible();
    const buf = this.data.buf;
    const i0 = Math.max(0, Math.ceil(start));
    const i1 = Math.min(this.data.length - 1, Math.floor(end));
    let min = Infinity;
    let max = -Infinity;
    let sum = 0;
    let n = 0;
    for (let i = i0; i <= i1; i++) {
      const v = buf[i];
      if (v !== v) continue;
      if (v < min) min = v;
      if (v > max) max = v;
      sum += v;
      n++;
    }
    if (!n) return;
    min /= 1000; max /= 1000;
    const mean = sum / n / 1000;

    let lo;
    let hi;
    if (this.gain === 'auto') {
      lo = Math.floor((min - 0.15) / 0.5) * 0.5;
      hi = Math.ceil((max + 0.15) / 0.5) * 0.5;
      if (hi - lo < 1.5) {
        const mid = Math.round((lo + hi)) / 2;
        lo = mid - 0.75;
        hi = mid + 0.75;
      }
    } else {
      const centre = this.filtered ? 0 : Math.round(mean * 2) / 2;
      lo = centre - this.gain;
      hi = centre + this.gain;
    }

    if (!this.hasRange || this.gain !== 'auto') {
      this.targetLo = lo;
      this.targetHi = hi;
      this.shrinkSince = null;
      if (!this.hasRange) { this.yLo = lo; this.yHi = hi; }
      this.hasRange = true;
    } else if (lo < this.targetLo || hi > this.targetHi) {
      this.targetLo = Math.min(lo, this.targetLo); // grow at once ...
      this.targetHi = Math.max(hi, this.targetHi);
      this.shrinkSince = null;
    } else if (lo > this.targetLo || hi < this.targetHi) {
      this.shrinkSince ??= this.lastMs;             // ... shrink only after 2 calm seconds
      if (this.lastMs - this.shrinkSince > 2000) {
        this.targetLo = lo;
        this.targetHi = hi;
        this.shrinkSince = null;
      }
    } else {
      this.shrinkSince = null;
    }

    if (Math.abs(this.targetLo - this.yLo) > 1e-3 || Math.abs(this.targetHi - this.yHi) > 1e-3) {
      const k = dt > 0 ? 1 - Math.exp(-dt / 0.12) : 1;
      this.yLo += (this.targetLo - this.yLo) * k;
      this.yHi += (this.targetHi - this.yHi) * k;
      this.dirty = true;
    } else {
      this.yLo = this.targetLo;
      this.yHi = this.targetHi;
    }
  }

  draw() {
    const { ctx, theme, pad } = this;
    const fs = this.session.fs;
    const { start, end, span } = this._visible();
    const x0 = pad.l;
    const x1 = this.w - pad.r;
    const y0 = pad.t;
    const y1 = this.h - pad.b;
    const plotW = x1 - x0;
    const plotH = y1 - y0;
    const xOf = (i) => x0 + ((i - start) / span) * plotW;
    const yOf = (mv) => y0 + ((this.yHi - mv) / (this.yHi - this.yLo)) * plotH;
    const t0 = this.session.ecgT0 ?? 0;

    ctx.font = theme.font;
    ctx.lineWidth = 1;

    // --- grid: 0.04 s / 0.1 mV fine, 0.2 s / 0.5 mV bold -------------------
    const pxPerFine = (0.04 * fs / span) * plotW;
    const tStart = t0 + start / fs;
    const tEnd = t0 + end / fs;
    const fine = [];
    const bold = [];
    const seconds = [];
    for (let k = Math.ceil(tStart / 0.04 - 1e-9); k * 0.04 <= tEnd + 1e-9; k++) {
      const x = xOf((k * 0.04 - t0) * fs);
      if (x < x0 - 0.5 || x > x1 + 0.5) continue;
      if (k % 25 === 0) seconds.push([x, k / 25]);
      if (k % 5 === 0) bold.push(x);
      else if (pxPerFine >= 6) fine.push(x);
    }
    const pxPerTenth = (0.1 / (this.yHi - this.yLo)) * plotH;
    const fineY = [];
    const boldY = [];
    for (let k = Math.ceil(this.yLo * 10 - 1e-6); k <= Math.floor(this.yHi * 10 + 1e-6); k++) {
      const y = yOf(k / 10);
      if (k % 5 === 0) boldY.push([y, k / 10]);
      else if (pxPerTenth >= 6) fineY.push(y);
    }

    ctx.strokeStyle = theme.grid;
    ctx.beginPath();
    for (const x of fine) vLine(ctx, x, y0, y1);
    for (const y of fineY) hLine(ctx, x0, x1, y);
    ctx.stroke();
    ctx.strokeStyle = theme.gridStrong;
    ctx.beginPath();
    for (const x of bold) vLine(ctx, x, y0, y1);
    for (const [y] of boldY) hLine(ctx, x0, x1, y);
    ctx.stroke();

    // --- axis labels --------------------------------------------------------
    ctx.fillStyle = theme.label;
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'right';
    const labelEvery = pxPerTenth * 5 >= 22 ? 1 : 2; // every 0.5 mV or every 1 mV
    for (const [y, mv] of boldY) {
      if (Math.round(mv * 2) % labelEvery === 0) ctx.fillText(mv.toFixed(1), x0 - 6, y);
    }
    ctx.textBaseline = 'top';
    ctx.textAlign = 'center';
    const secEvery = (plotW / this.windowS) >= 44 ? 1 : 2;
    for (const [x, sec] of seconds) {
      if (sec % secEvery === 0 && x > x0 + 12 && x < x1 - 12) ctx.fillText(formatClock(sec), x, y1 + 6);
    }
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillText('mV', 4, y0 - 2);

    // --- trace --------------------------------------------------------------
    const buf = this.data.buf;
    const n = this.data.length;
    if (!n) return;
    ctx.save();
    ctx.beginPath();
    ctx.rect(x0, y0, plotW, plotH);
    ctx.clip();

    const i0 = Math.max(0, Math.floor(start));
    const iLast = Math.min(n - 1, Math.floor(end));
    ctx.beginPath();
    let pen = false;
    let headX = null;
    let headY = null;
    for (let i = i0; i <= iLast; i++) {
      const v = buf[i];
      if (v !== v) { pen = false; continue; }
      const x = xOf(i);
      const y = yOf(v / 1000);
      if (pen) ctx.lineTo(x, y);
      else ctx.moveTo(x, y);
      pen = true;
      headX = x; headY = y;
    }
    // Interpolate to the fractional play position so the head moves smoothly.
    if (pen && iLast + 1 < n && end > iLast) {
      const a = buf[iLast];
      const b = buf[iLast + 1];
      if (b === b) {
        headX = xOf(end);
        headY = yOf((a + (b - a) * (end - iLast)) / 1000);
        ctx.lineTo(headX, headY);
      }
    }
    ctx.strokeStyle = theme.ecg;
    ctx.lineWidth = 1.6;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.stroke();

    if (!this.paused && headX !== null && headX > x1 - 3) {
      ctx.fillStyle = theme.ecg;
      ctx.shadowColor = theme.ecg;
      ctx.shadowBlur = 10;
      ctx.beginPath();
      ctx.arc(headX, headY, 2.6, 0, 2 * Math.PI);
      ctx.fill();
    }
    ctx.restore();

    // --- crosshair while paused --------------------------------------------
    if (this.paused && this.hoverX !== null) {
      const i = Math.round(start + ((this.hoverX - x0) / plotW) * span);
      const v = i >= 0 && i < n ? buf[i] : NaN;
      if (v === v) {
        const x = xOf(i);
        const y = yOf(v / 1000);
        ctx.strokeStyle = theme.axis;
        ctx.lineWidth = 1;
        ctx.beginPath();
        vLine(ctx, x, y0, y1);
        ctx.stroke();
        ctx.fillStyle = theme.ecg;
        ctx.strokeStyle = theme.surface;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(x, y, 4, 0, 2 * Math.PI);
        ctx.fill();
        ctx.stroke();
        showTip(this.tip, this.canvas, x, y,
          `<b>${(v / 1000).toFixed(3)} mV</b><span>${formatClock(t0 + i / fs, true)}</span>`);
      } else if (this.tip) {
        this.tip.hidden = true;
      }
    }
  }

  _bindPointer() {
    const c = this.canvas;
    let drag = null;
    const localX = (e) => e.clientX - c.getBoundingClientRect().left;

    c.addEventListener('pointerdown', (e) => {
      if (!this.paused) return;
      drag = { x: e.clientX, end: this.viewEnd };
      c.setPointerCapture(e.pointerId);
    });
    c.addEventListener('pointermove', (e) => {
      if (!this.paused) return;
      if (drag) {
        const span = this.windowS * this.session.fs;
        const plotW = this.w - this.pad.l - this.pad.r;
        const total = this.data.length;
        this.viewEnd = clamp(drag.end - ((e.clientX - drag.x) / plotW) * span, Math.min(span, total), total);
        this.hoverX = null;
        if (this.tip) this.tip.hidden = true;
      } else {
        this.hoverX = localX(e);
      }
      this.dirty = true;
    });
    const release = () => { drag = null; };
    c.addEventListener('pointerup', release);
    c.addEventListener('pointercancel', release);
    c.addEventListener('pointerleave', () => {
      if (drag) return;
      this.hoverX = null;
      if (this.tip) this.tip.hidden = true;
      this.dirty = true;
    });
  }
}

/**
 * One ECG strip in print layout: 25 mm/s and 10 mm/mV on millimetre paper.
 * `pxPerMm` sets the resolution of the bitmap.
 */
export function drawEcgStrip(canvas, samples, { fs, seconds, mvRange, startTime, pxPerMm = 8 }) {
  const wMm = seconds * 25;
  const hMm = mvRange * 10;
  canvas.width = Math.round(wMm * pxPerMm);
  canvas.height = Math.round(hMm * pxPerMm);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  for (const [stepMm, color, width] of [[1, '#f6c9cf', 1], [5, '#e9949f', 1.5]]) {
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.beginPath();
    for (let mm = 0; mm <= wMm; mm += stepMm) { ctx.moveTo(mm * pxPerMm, 0); ctx.lineTo(mm * pxPerMm, canvas.height); }
    for (let mm = 0; mm <= hMm; mm += stepMm) { ctx.moveTo(0, mm * pxPerMm); ctx.lineTo(canvas.width, mm * pxPerMm); }
    ctx.stroke();
  }

  // Centre the strip on its median so a baseline offset does not push it off the paper.
  const valid = Array.from(samples).filter((v) => v === v).sort((a, b) => a - b);
  const median = valid.length ? valid[valid.length >> 1] : 0;
  const yOf = (uv) => canvas.height * 0.55 - ((uv - median) / 1000) * 10 * pxPerMm;

  ctx.strokeStyle = '#111';
  ctx.lineWidth = 0.25 * pxPerMm;
  ctx.lineJoin = 'round';
  ctx.beginPath();
  let pen = false;
  for (let i = 0; i < samples.length; i++) {
    const v = samples[i];
    if (v !== v) { pen = false; continue; }
    const x = (i / fs) * 25 * pxPerMm;
    if (pen) ctx.lineTo(x, yOf(v));
    else ctx.moveTo(x, yOf(v));
    pen = true;
  }
  ctx.stroke();

  ctx.fillStyle = '#333';
  ctx.font = `${2.6 * pxPerMm}px system-ui, sans-serif`;
  ctx.textBaseline = 'top';
  ctx.fillText(formatClock(startTime), 1.2 * pxPerMm, 1 * pxPerMm);
}

// ---------------------------------------------------------------------------
// Time series (heart rate, RR tachogram)
// ---------------------------------------------------------------------------

export class TimeChart extends CanvasView {
  /**
   * options: color key, unit, step (y rounding), minSpan, fill (area under the line),
   * dots (draw every sample when there is room), gapS (break the line after a pause)
   */
  constructor(canvas, tip, options = {}) {
    super(canvas, options);
    this.tip = tip;
    this.o = { color: 'hr', unit: '', step: 10, minSpan: 30, fill: false, dots: false, gapS: 6, decimals: 0, ...options };
    this.t = new Float64Array(0);
    this.v = new Float32Array(0);
    this.flags = null;
    this.t0 = 0;
    this.t1 = 60;
    this.hoverT = null;
    this.hoverOwner = false;
    this.onHover = null;
    this.pad = { l: 44, r: 10, t: 10, b: 22 };
    if (!options.fixed) this._bindPointer();
  }

  setData(t, v, flags = null) {
    this.t = t;
    this.v = v;
    this.flags = flags;
    this.dirty = true;
  }

  setRange(t0, t1) {
    if (t0 === this.t0 && t1 === this.t1) return;
    this.t0 = t0;
    this.t1 = t1;
    this.dirty = true;
  }

  setHover(t, owner = false) {
    this.hoverT = t;
    this.hoverOwner = owner;
    if (t === null && this.tip) this.tip.hidden = true;
    this.dirty = true;
  }

  draw() {
    const { ctx, theme, pad, t, v, flags, o } = this;
    const color = theme[o.color];
    const x0 = pad.l;
    const x1 = this.w - pad.r;
    const y0 = pad.t;
    const y1 = this.h - pad.b;
    const plotW = x1 - x0;
    const plotH = y1 - y0;
    const span = this.t1 - this.t0;
    const xOf = (time) => x0 + ((time - this.t0) / span) * plotW;

    // Visible index range, one extra sample on each side so lines run to the edge.
    const n = t.length;
    const i0 = Math.max(0, lowerBound(t, this.t0, n) - 1);
    const i1 = Math.min(n - 1, lowerBound(t, this.t1, n));

    // --- y range from the normal samples in view ---------------------------
    let min = Infinity;
    let max = -Infinity;
    for (let i = i0; i <= i1; i++) {
      if (flags?.[i]) continue;
      if (v[i] < min) min = v[i];
      if (v[i] > max) max = v[i];
    }
    if (min === Infinity) { min = o.fallback?.[0] ?? 50; max = o.fallback?.[1] ?? 100; }
    let lo = Math.floor((min - o.step * 0.3) / o.step) * o.step;
    let hi = Math.ceil((max + o.step * 0.3) / o.step) * o.step;
    if (hi - lo < o.minSpan) {
      const mid = (lo + hi) / 2;
      lo = Math.floor((mid - o.minSpan / 2) / o.step) * o.step;
      hi = lo + o.minSpan;
    }
    const yOf = (value) => y0 + ((hi - value) / (hi - lo)) * plotH;

    // --- grid and axes ------------------------------------------------------
    ctx.font = theme.font;
    ctx.lineWidth = 1;
    ctx.strokeStyle = theme.grid;
    ctx.fillStyle = theme.label;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    const yStep = niceStep((hi - lo) / Math.max(2, Math.floor(plotH / 34)));
    ctx.beginPath();
    for (let y = Math.ceil(lo / yStep) * yStep; y <= hi + 1e-6; y += yStep) {
      hLine(ctx, x0, x1, yOf(y));
      ctx.fillText(String(Math.round(y)), x0 - 6, yOf(y));
    }
    ctx.stroke();

    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    const xStep = timeStep(span / Math.max(2, Math.floor(plotW / 80)));
    for (let time = Math.ceil(this.t0 / xStep) * xStep; time <= this.t1; time += xStep) {
      const x = xOf(time);
      if (x > x0 + 14 && x < x1 - 14) ctx.fillText(formatClock(time), x, y1 + 6);
    }

    if (!n) return;

    // --- line (normal samples only, broken at pauses) ----------------------
    ctx.save();
    ctx.beginPath();
    ctx.rect(x0, y0 - 4, plotW, plotH + 8);
    ctx.clip();

    const segments = [];
    let seg = null;
    let lastT = -Infinity;
    let visible = 0;
    for (let i = i0; i <= i1; i++) {
      if (flags?.[i]) continue;
      if (!seg || t[i] - lastT > o.gapS) {
        seg = [];
        segments.push(seg);
      }
      seg.push(xOf(t[i]), yOf(v[i]));
      lastT = t[i];
      visible++;
    }

    if (o.fill) {
      const gradient = ctx.createLinearGradient(0, y0, 0, y1);
      gradient.addColorStop(0, `${color}40`);
      gradient.addColorStop(1, `${color}00`);
      ctx.fillStyle = gradient;
      for (const s of segments) {
        if (s.length < 4) continue;
        ctx.beginPath();
        ctx.moveTo(s[0], y1);
        for (let k = 0; k < s.length; k += 2) ctx.lineTo(s[k], s[k + 1]);
        ctx.lineTo(s[s.length - 2], y1);
        ctx.closePath();
        ctx.fill();
      }
    }

    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.beginPath();
    for (const s of segments) {
      ctx.moveTo(s[0], s[1]);
      for (let k = 2; k < s.length; k += 2) ctx.lineTo(s[k], s[k + 1]);
    }
    ctx.stroke();

    if (o.dots && visible < plotW / 5) {
      ctx.fillStyle = color;
      ctx.beginPath();
      for (const s of segments) {
        for (let k = 0; k < s.length; k += 2) {
          ctx.moveTo(s[k] + 2.2, s[k + 1]);
          ctx.arc(s[k], s[k + 1], 2.2, 0, 2 * Math.PI);
        }
      }
      ctx.fill();
    }

    // --- artifacts: hollow diamonds, pinned to the edge if out of range ----
    if (flags) {
      ctx.strokeStyle = theme.warn;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      for (let i = i0; i <= i1; i++) {
        if (!flags[i]) continue;
        const x = xOf(t[i]);
        const y = clamp(yOf(v[i]), y0 + 2, y1 - 2);
        ctx.moveTo(x, y - 4.5);
        ctx.lineTo(x + 4.5, y);
        ctx.lineTo(x, y + 4.5);
        ctx.lineTo(x - 4.5, y);
        ctx.closePath();
      }
      ctx.stroke();
    }
    ctx.restore();

    // --- newest value / hover ----------------------------------------------
    const mark = (i, withTip) => {
      const x = xOf(t[i]);
      if (x < x0 - 1 || x > x1 + 1) return;
      const bad = !!flags?.[i];
      const y = clamp(yOf(v[i]), y0 + 2, y1 - 2);
      ctx.fillStyle = bad ? theme.warn : color;
      ctx.strokeStyle = theme.surface;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(x, y, 4, 0, 2 * Math.PI);
      ctx.fill();
      ctx.stroke();
      if (withTip) {
        showTip(this.tip, this.canvas, x, y,
          `<b>${v[i].toFixed(o.decimals)} ${o.unit}</b>${bad ? '<em>artifact, not used</em>' : ''}<span>${formatClock(t[i])}</span>`);
      }
    };

    if (this.hoverT !== null) {
      let i = clamp(lowerBound(t, this.hoverT, n), 0, n - 1);
      if (i > 0 && this.hoverT - t[i - 1] < t[i] - this.hoverT) i--;
      if (Math.abs(t[i] - this.hoverT) < Math.max(o.gapS, span / 40)) {
        ctx.strokeStyle = theme.axis;
        ctx.lineWidth = 1;
        ctx.beginPath();
        vLine(ctx, xOf(t[i]), y0, y1);
        ctx.stroke();
        mark(i, true);
      } else if (this.tip) {
        this.tip.hidden = true;
      }
    } else if (!flags?.[n - 1]) {
      mark(n - 1, false);
    }
  }

  _bindPointer() {
    const c = this.canvas;
    const update = (e) => {
      const x = e.clientX - c.getBoundingClientRect().left;
      const plotW = this.w - this.pad.l - this.pad.r;
      const time = this.t0 + ((x - this.pad.l) / plotW) * (this.t1 - this.t0);
      this.setHover(time, true);
      this.onHover?.(time);
    };
    const clear = () => {
      this.setHover(null);
      this.onHover?.(null);
    };
    c.addEventListener('pointermove', update);
    c.addEventListener('pointerdown', update);
    c.addEventListener('pointerleave', clear);
    c.addEventListener('pointercancel', clear);
  }
}

// ---------------------------------------------------------------------------
// Poincare plot
// ---------------------------------------------------------------------------

/** RR[n] against RR[n+1] with the SD1/SD2 ellipse. */
export class PoincareChart extends CanvasView {
  constructor(canvas, tip, options = {}) {
    super(canvas, options);
    this.tip = tip;
    this.a = [];
    this.b = [];
    this.metrics = null;
    this.hover = null;
    this.geometry = null;
    if (!options.fixed) {
      canvas.addEventListener('pointermove', (e) => this._hover(e));
      canvas.addEventListener('pointerdown', (e) => this._hover(e));
      canvas.addEventListener('pointerleave', () => {
        this.hover = null;
        if (this.tip) this.tip.hidden = true;
        this.dirty = true;
      });
    }
  }

  setData(a, b, metrics) {
    this.a = a;
    this.b = b;
    this.metrics = metrics;
    this.dirty = true;
  }

  draw() {
    const { ctx, theme, a, b } = this;
    const padL = 44;
    const padB = 34;
    const padT = 10;
    const padR = 18;
    const side = Math.min(this.w - padL - padR, this.h - padT - padB);
    const x0 = padL + (this.w - padL - padR - side) / 2;
    const y0 = padT;
    const x1 = x0 + side;
    const y1 = y0 + side;

    let min = Infinity;
    let max = -Infinity;
    for (let i = 0; i < a.length; i++) {
      min = Math.min(min, a[i], b[i]);
      max = Math.max(max, a[i], b[i]);
    }
    if (min === Infinity) { min = 700; max = 1100; }
    let lo = Math.floor((min - 30) / 100) * 100;
    let hi = Math.ceil((max + 30) / 100) * 100;
    if (hi - lo < 300) { lo -= 100; hi += 100; }
    const scale = side / (hi - lo);
    const xOf = (v) => x0 + (v - lo) * scale;
    const yOf = (v) => y1 - (v - lo) * scale;
    this.geometry = { xOf, yOf };

    ctx.font = theme.font;
    ctx.lineWidth = 1;
    ctx.strokeStyle = theme.grid;
    ctx.fillStyle = theme.label;
    const step = niceStep((hi - lo) / Math.max(2, Math.floor(side / 48)));
    ctx.beginPath();
    for (let v = Math.ceil(lo / step) * step; v <= hi + 1e-6; v += step) {
      vLine(ctx, xOf(v), y0, y1);
      hLine(ctx, x0, x1, yOf(v));
    }
    ctx.stroke();
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    for (let v = Math.ceil(lo / step) * step; v <= hi + 1e-6; v += step) ctx.fillText(String(v), x0 - 6, yOf(v));
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    for (let v = Math.ceil(lo / step) * step; v <= hi + 1e-6; v += step) ctx.fillText(String(v), xOf(v), y1 + 6);
    ctx.fillText('RR n (ms)', (x0 + x1) / 2, y1 + 20);
    ctx.save();
    ctx.translate(11, (y0 + y1) / 2);
    ctx.rotate(-Math.PI / 2);
    ctx.textBaseline = 'middle';
    ctx.fillText('RR n+1 (ms)', 0, 0);
    ctx.restore();

    // identity line
    ctx.strokeStyle = theme.axis;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(x0, y1);
    ctx.lineTo(x1, y0);
    ctx.stroke();
    ctx.setLineDash([]);

    if (!a.length) return;
    ctx.save();
    ctx.beginPath();
    ctx.rect(x0, y0, side, side);
    ctx.clip();

    ctx.fillStyle = `${theme.rr}8c`;
    ctx.beginPath();
    for (let i = 0; i < a.length; i++) {
      const x = xOf(a[i]);
      const y = yOf(b[i]);
      ctx.moveTo(x + 2.6, y);
      ctx.arc(x, y, 2.6, 0, 2 * Math.PI);
    }
    ctx.fill();

    const m = this.metrics;
    if (m && m.sd1 > 0 && m.sd2 > 0) {
      // Ellipse centred on the mean, long axis (SD2) along the identity line.
      ctx.translate(xOf(m.meanRr), yOf(m.meanRr));
      ctx.rotate(-Math.PI / 4);
      ctx.strokeStyle = theme.ink;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.ellipse(0, 0, m.sd2 * scale, m.sd1 * scale, 0, 0, 2 * Math.PI);
      ctx.stroke();
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(-m.sd2 * scale, 0); ctx.lineTo(m.sd2 * scale, 0);
      ctx.moveTo(0, -m.sd1 * scale); ctx.lineTo(0, m.sd1 * scale);
      ctx.stroke();
    }
    ctx.restore();

    if (this.hover !== null && this.hover < a.length) {
      const i = this.hover;
      const x = xOf(a[i]);
      const y = yOf(b[i]);
      ctx.fillStyle = theme.rr;
      ctx.strokeStyle = theme.surface;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(x, y, 4.5, 0, 2 * Math.PI);
      ctx.fill();
      ctx.stroke();
      showTip(this.tip, this.canvas, x, y,
        `<b>${Math.round(a[i])} → ${Math.round(b[i])} ms</b><span>change ${(b[i] - a[i] >= 0 ? '+' : '') + Math.round(b[i] - a[i])} ms</span>`);
    }
  }

  _hover(e) {
    if (!this.geometry) return;
    const rect = this.canvas.getBoundingClientRect();
    const px = e.clientX - rect.left;
    const py = e.clientY - rect.top;
    let best = null;
    let bestD = 18 * 18;
    for (let i = 0; i < this.a.length; i++) {
      const d = (this.geometry.xOf(this.a[i]) - px) ** 2 + (this.geometry.yOf(this.b[i]) - py) ** 2;
      if (d < bestD) { bestD = d; best = i; }
    }
    if (best !== this.hover) {
      this.hover = best;
      if (best === null && this.tip) this.tip.hidden = true;
      this.dirty = true;
    }
  }
}
