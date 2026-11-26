// Time-domain heart rate variability from RR intervals.
//
// The old version computed RMSSD/SDNN over every interval since program start
// without any cleaning, so a single missed or extra beat (chest straps produce
// those regularly, e.g. when the strap moves) inflated the numbers for the rest
// of the session. Here artifacts are flagged first and the metrics are computed
// over a bounded window from normal-to-normal (NN) intervals only.

export const RR_MIN_MS = 300;   // 200 bpm
export const RR_MAX_MS = 2200;  // ~27 bpm
export const ARTIFACT_REL_DEVIATION = 0.2; // vs. local median
const MEDIAN_HALF_WIDTH = 5;               // up to 5 neighbours on each side
export const MIN_INTERVALS = 10;           // below this no metrics are reported

/**
 * Returns a Uint8Array, 1 where an RR interval is not a normal beat.
 *
 * An interval is flagged if it is physiologically implausible or deviates more
 * than 20 % from the median of its neighbours. That catches missed beats (~2x),
 * extra detections (~0.5x) and ectopic beats, and leaves normal respiratory
 * variation alone.
 */
export function flagArtifacts(rr) {
  const n = rr.length;
  const flags = new Uint8Array(n);
  const neighbours = [];
  for (let i = 0; i < n; i++) {
    const v = rr[i];
    if (!(v >= RR_MIN_MS && v <= RR_MAX_MS)) {
      flags[i] = 1;
      continue;
    }
    neighbours.length = 0;
    const lo = Math.max(0, i - MEDIAN_HALF_WIDTH);
    const hi = Math.min(n - 1, i + MEDIAN_HALF_WIDTH);
    for (let j = lo; j <= hi; j++) {
      if (j !== i && rr[j] >= RR_MIN_MS && rr[j] <= RR_MAX_MS) neighbours.push(rr[j]);
    }
    if (neighbours.length < 2) continue; // nothing to judge against yet
    neighbours.sort((a, b) => a - b);
    const mid = neighbours.length >> 1;
    const median = neighbours.length % 2 ? neighbours[mid] : (neighbours[mid - 1] + neighbours[mid]) / 2;
    if (Math.abs(v - median) > ARTIFACT_REL_DEVIATION * median) flags[i] = 1;
  }
  return flags;
}

/** [RR[n], RR[n+1]] for all neighbouring intervals that are both normal. */
export function successivePairs(rr, flags) {
  const a = [];
  const b = [];
  for (let i = 0; i + 1 < rr.length; i++) {
    if (!flags[i] && !flags[i + 1]) {
      a.push(rr[i]);
      b.push(rr[i + 1]);
    }
  }
  return [a, b];
}

function sampleStd(values, mean) {
  if (values.length < 2) return 0;
  let ss = 0;
  for (const v of values) ss += (v - mean) ** 2;
  return Math.sqrt(ss / (values.length - 1));
}

/**
 * Time-domain HRV for one analysis window, or null while there is too little data.
 *
 * Successive differences are only formed between intervals that were adjacent in
 * the original series, so removing an artifact never creates a fake jump.
 */
export function computeHrv(rr, flags = flagArtifacts(rr)) {
  const nn = [];
  let artifacts = 0;
  let total = 0;
  for (let i = 0; i < rr.length; i++) {
    total += rr[i];
    if (flags[i]) artifacts++;
    else nn.push(rr[i]);
  }
  const [a, b] = successivePairs(rr, flags);
  if (nn.length < MIN_INTERVALS || a.length < MIN_INTERVALS - 1) return null;

  const meanRr = nn.reduce((s, v) => s + v, 0) / nn.length;
  const sdnn = sampleStd(nn, meanRr);

  const diffs = a.map((v, i) => b[i] - v);
  let sumSq = 0;
  let over50 = 0;
  let sumDiff = 0;
  for (const d of diffs) {
    sumSq += d * d;
    sumDiff += d;
    if (Math.abs(d) > 50) over50++;
  }
  const rmssd = Math.sqrt(sumSq / diffs.length);
  const sdsd = sampleStd(diffs, sumDiff / diffs.length);

  return {
    nIntervals: nn.length,
    nArtifacts: artifacts,
    artifactPct: (100 * artifacts) / rr.length,
    durationS: total / 1000,
    meanRr,
    meanHr: 60000 / meanRr,
    sdnn,
    rmssd,
    pnn50: (100 * over50) / diffs.length,
    sd1: Math.SQRT1_2 * sdsd,
    sd2: Math.sqrt(Math.max(2 * sdnn * sdnn - 0.5 * sdsd * sdsd, 0)),
  };
}
