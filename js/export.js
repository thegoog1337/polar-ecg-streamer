// CSV downloads and the printable report.

import { PoincareChart, TimeChart, drawEcgStrip, formatClock, printTheme } from './charts.js';
import { computeHrv, successivePairs } from './hrv.js';

const STRIP_SECONDS = 10;
const STRIP_COUNT = 5;      // one landscape page of ECG
const STRIP_MV = 3;

function stamp(date) {
  const p = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}_${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`;
}

export function rrCsv(session) {
  const t = session.rrT.data;
  const rr = session.rrMs.data;
  const flags = session.rrFlag.data;
  const lines = ['time_s,rr_ms,artifact'];
  for (let i = 0; i < t.length; i++) lines.push(`${t[i].toFixed(3)},${rr[i].toFixed(1)},${flags[i]}`);
  return lines.join('\n') + '\n';
}

export function hrCsv(session) {
  const t = session.hrT.data;
  const bpm = session.hrBpm.data;
  const lines = ['time_s,bpm'];
  for (let i = 0; i < t.length; i++) lines.push(`${t[i].toFixed(3)},${bpm[i]}`);
  return lines.join('\n') + '\n';
}

/** Raw and display-filtered ECG in microvolts; empty cells where samples were lost or the signal was settling. */
export function ecgCsv(session) {
  const raw = session.ecgRaw.data;
  const filtered = session.ecgFiltered.data;
  const t0 = session.ecgT0 ?? 0;
  const parts = ['time_s,ecg_uv,ecg_filtered_uv\n'];
  let chunk = [];
  for (let i = 0; i < raw.length; i++) {
    const time = (t0 + i / session.fs).toFixed(4);
    const shown = filtered[i] === filtered[i] ? filtered[i].toFixed(1) : ''; // empty while the signal settles
    chunk.push(raw[i] === raw[i] ? `${time},${raw[i]},${shown}` : `${time},,`);
    if (chunk.length === 20000) {
      parts.push(chunk.join('\n') + '\n');
      chunk = [];
    }
  }
  if (chunk.length) parts.push(chunk.join('\n') + '\n');
  return parts;
}

/** Hand a text file to the user: share sheet on phones, normal download elsewhere. */
export async function saveFile(session, kind, content) {
  const name = `polar_${stamp(session.startedAt ?? new Date())}_${kind}.csv`;
  const blob = new Blob(Array.isArray(content) ? content : [content], { type: 'text/csv' });

  const coarse = window.matchMedia?.('(pointer: coarse)').matches;
  if (coarse && navigator.canShare) {
    const file = new File([blob], name, { type: 'text/csv' });
    if (navigator.canShare({ files: [file] })) {
      try {
        await navigator.share({ files: [file], title: name });
        return;
      } catch (err) {
        if (err.name === 'AbortError') return; // user closed the share sheet
      }
    }
  }
  const url = URL.createObjectURL(blob);
  const link = Object.assign(document.createElement('a'), { href: url, download: name });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

/**
 * Build the print layout into `root` and open the print dialog ("Save as PDF").
 * `ecgEndIndex` is the sample at the right end of the last strip (the paused
 * view position, or the newest sample).
 */
export function printReport(root, session, { deviceName, ecgEndIndex }) {
  root.replaceChildren();
  const rr = session.rrMs.data;
  const flags = session.rrFlag.data;
  const hrv = computeHrv(rr, flags);
  const hr = session.hrSummary();
  const duration = session.durationS;
  const fmt = (v, d = 0) => (v == null || Number.isNaN(v) ? '-' : v.toFixed(d));

  root.append(
    el('h1', { textContent: 'Heart rate, HRV and ECG report' }),
    el('p', {
      className: 'meta',
      textContent: `${deviceName || 'Polar sensor'} · started ${(session.startedAt ?? new Date()).toLocaleString()} · duration ${formatClock(duration)}`,
    }),
  );

  const stats = [
    ['Mean heart rate', `${fmt(hr?.mean)} bpm`],
    ['Min / max heart rate', hr ? `${hr.min} / ${hr.max} bpm` : '-'],
    ['Mean RR', `${fmt(hrv?.meanRr)} ms`],
    ['SDNN', `${fmt(hrv?.sdnn, 1)} ms`],
    ['RMSSD', `${fmt(hrv?.rmssd, 1)} ms`],
    ['pNN50', `${fmt(hrv?.pnn50, 1)} %`],
    ['SD1', `${fmt(hrv?.sd1, 1)} ms`],
    ['SD2', `${fmt(hrv?.sd2, 1)} ms`],
    ['Beats analysed', hrv ? String(hrv.nIntervals) : String(rr.length)],
    ['Artifacts excluded', `${session.nArtifacts}${rr.length ? ` (${((100 * session.nArtifacts) / rr.length).toFixed(1)} %)` : ''}`],
    ['ECG recorded', session.ecgRaw.length ? formatClock(session.ecgRaw.length / session.fs) : 'none'],
    ['ECG samples lost', String(session.ecgLostSamples)],
  ];
  root.append(el('dl', { className: 'report-stats' },
    ...stats.map(([k, v]) => el('div', {}, el('dt', { textContent: k }), el('dd', { textContent: v })))));

  // --- charts over the whole session ----------------------------------------
  const end = Math.max(duration, 60);
  const hrCanvas = el('canvas');
  const rrCanvas = el('canvas');
  const poincareCanvas = el('canvas');
  root.append(el('div', { className: 'report-charts' },
    el('div', {},
      el('h2', { textContent: 'Heart rate (bpm)' }), hrCanvas,
      el('h2', { textContent: 'RR intervals (ms) - diamonds mark excluded artifacts' }), rrCanvas),
    el('div', {}, el('h2', { textContent: 'Poincaré plot' }), poincareCanvas)));

  const hrChart = new TimeChart(hrCanvas, null, {
    theme: printTheme, fixed: { w: 640, h: 190 }, color: 'hr', unit: 'bpm', step: 10, minSpan: 30, fill: true,
  });
  hrChart.setData(session.hrT.data, session.hrBpm.data);
  hrChart.setRange(0, end);
  hrChart.render();

  const rrChart = new TimeChart(rrCanvas, null, {
    theme: printTheme, fixed: { w: 640, h: 190 }, color: 'rr', unit: 'ms', step: 100, minSpan: 300, fallback: [700, 1100],
  });
  rrChart.setData(session.rrT.data, rr, flags);
  rrChart.setRange(0, end);
  rrChart.render();

  const poincare = new PoincareChart(poincareCanvas, null, { theme: printTheme, fixed: { w: 330, h: 350 } });
  poincare.setData(...successivePairs(rr, flags), hrv);
  poincare.render();

  // --- ECG strips ------------------------------------------------------------
  const raw = session.ecgFiltered.data;
  if (raw.length) {
    const perStrip = STRIP_SECONDS * session.fs;
    const last = Math.min(raw.length, Math.max(perStrip, Math.round(ecgEndIndex ?? raw.length)));
    const first = Math.max(0, last - STRIP_COUNT * perStrip);
    const page = el('div', { className: 'page' },
      el('h2', { textContent: `ECG ${formatClock((session.ecgT0 ?? 0) + first / session.fs)} - ${formatClock((session.ecgT0 ?? 0) + last / session.fs)} · 25 mm/s · 10 mm/mV · display filter 0.5 Hz high-pass + 50 Hz notch` }));
    for (let start = first; start < last; start += perStrip) {
      const canvas = el('canvas', { className: 'strip' });
      drawEcgStrip(canvas, raw.subarray(start, Math.min(last, start + perStrip)), {
        fs: session.fs,
        seconds: STRIP_SECONDS,
        mvRange: STRIP_MV,
        startTime: (session.ecgT0 ?? 0) + start / session.fs,
      });
      page.append(canvas);
    }
    root.append(page);
  }

  root.append(el('p', {
    className: 'note',
    textContent: 'Recorded with a consumer chest strap. Not a medical device and not suitable for diagnosis.',
  }));

  // Give the browser one frame to lay the report out before the dialog blocks.
  requestAnimationFrame(() => setTimeout(() => window.print(), 50));
}
