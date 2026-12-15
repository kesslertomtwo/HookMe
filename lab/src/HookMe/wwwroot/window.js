// Picks which few seconds of a 30-second preview to play.
//   pickWindow  (v1): loudness + onset activity. Kept as the A/B baseline.
//   pickHook    (v2): adds repetition (chroma self-similarity) and "lift" (energy rising into a section),
//                     scored with per-user weights the server learns from votes.

export const FEATURES = ['repeat', 'energy', 'lift', 'activity', 'bright'];
export const DEFAULT_WEIGHTS = { repeat: 0.45, energy: 0.2, lift: 0.15, activity: 0.1, bright: 0.1 };

export function mixdown(channels) {
  if (channels.length === 1) return channels[0];
  const out = new Float32Array(channels[0].length);
  for (const ch of channels) for (let i = 0; i < out.length; i++) out[i] += ch[i] / channels.length;
  return out;
}

// ---------- v1 (baseline) ----------
export function pickWindow(samples, sampleRate, windowSec, { randomness = 0.3, rng = Math.random, hopSec = 0.1, edgeSec = 1.5 } = {}) {
  const hop = Math.max(1, Math.floor(sampleRate * hopSec));
  const frames = Math.floor(samples.length / hop);
  const win = Math.max(1, Math.round(windowSec / hopSec));
  if (frames <= win) return 0;
  const rms = new Float64Array(frames);
  for (let f = 0; f < frames; f++) {
    let s = 0;
    for (let i = f * hop, end = i + hop; i < end; i++) s += samples[i] * samples[i];
    rms[f] = Math.sqrt(s / hop);
  }
  const flux = new Float64Array(frames);
  for (let f = 1; f < frames; f++) flux[f] = Math.max(0, rms[f] - rms[f - 1]);
  const pr = prefix(rms), pf = prefix(flux);
  let [lo, hi] = range(frames, win, Math.round(edgeSec / hopSec));
  const scores = [];
  let maxE = 1e-12, maxF = 1e-12;
  for (let s = lo; s <= hi; s++) {
    const e = (pr[s + win] - pr[s]) / win, x = (pf[s + win] - pf[s]) / win;
    scores.push([s, e, x]);
    maxE = Math.max(maxE, e); maxF = Math.max(maxF, x);
  }
  const ranked = scores.map(([s, e, x]) => [s, 0.75 * e / maxE + 0.25 * x / maxF]).sort((a, b) => b[1] - a[1]);
  return +(choose(ranked, randomness, rng) * hopSec).toFixed(2);
}

// ---------- v2 (hook finder) ----------
/**
 * Frame-level analysis at 10 frames/s: loudness, onset activity, brightness, and a 12-note chroma vector.
 * Audio is decimated to ~11 kHz first; chroma uses 1024-point FFTs (55 Hz–4 kHz).
 */
export function analyzeClip(samples, sampleRate, { hopSec = 0.1 } = {}) {
  const dec = Math.max(1, Math.floor(sampleRate / 11025));
  const sr = sampleRate / dec;
  const x = new Float32Array(Math.floor(samples.length / dec));
  for (let i = 0; i < x.length; i++) {
    let s = 0;
    for (let k = 0; k < dec; k++) s += samples[i * dec + k];
    x[i] = s / dec;
  }
  const hop = Math.max(1, Math.round(sr * hopSec)), N = 1024;
  const frames = Math.max(0, Math.floor((x.length - N) / hop) + 1);
  const rms = new Float64Array(frames), bright = new Float64Array(frames), chroma = [];
  const re = new Float64Array(N), im = new Float64Array(N), hann = new Float64Array(N);
  for (let i = 0; i < N; i++) hann[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (N - 1));
  // Map each FFT bin to a pitch class once.
  const binPc = new Int8Array(N / 2).fill(-1);
  for (let b = 1; b < N / 2; b++) {
    const f = b * sr / N;
    if (f >= 55 && f <= 4000) binPc[b] = ((Math.round(12 * Math.log2(f / 440)) + 69) % 12 + 12) % 12;
  }
  for (let f = 0; f < frames; f++) {
    const off = f * hop;
    let e = 0;
    for (let i = 0; i < N; i++) { const v = x[off + i]; e += v * v; re[i] = v * hann[i]; im[i] = 0; }
    rms[f] = Math.sqrt(e / N);
    fft(re, im);
    const c = new Float64Array(12);
    let mag = 0, wsum = 0;
    for (let b = 1; b < N / 2; b++) {
      const m = Math.hypot(re[b], im[b]);
      mag += m; wsum += m * b;
      if (binPc[b] >= 0) c[binPc[b]] += m;
    }
    bright[f] = mag > 0 ? wsum / mag / (N / 2) : 0;
    let norm = 0;
    for (const v of c) norm += v * v;
    norm = Math.sqrt(norm) || 1;
    for (let k = 0; k < 12; k++) c[k] /= norm;
    chroma.push(c);
  }
  const flux = new Float64Array(frames);
  for (let f = 1; f < frames; f++) flux[f] = Math.max(0, rms[f] - rms[f - 1]);
  return { frames, hopSec, rms, flux, bright, chroma, repeat: repetition(chroma, Math.round(1 / hopSec), Math.round(1.5 / hopSec)) };
}

/**
 * Self-similarity: for each frame, the best match of the next `len` frames against any passage at least
 * `minLag` frames away (a diagonal stripe in the self-similarity matrix). High = this bit comes back.
 */
export function repetition(chroma, len, minLag) {
  const n = chroma.length, out = new Float64Array(n);
  if (n < len + minLag) return out;
  const sim = (a, b) => { let s = 0; for (let k = 0; k < 12; k++) s += a[k] * b[k]; return s; };
  for (let i = 0; i + len <= n; i++) {
    let best = 0;
    for (let j = 0; j + len <= n; j++) {
      if (Math.abs(i - j) < minLag) continue;
      let s = 0;
      for (let d = 0; d < len; d++) s += sim(chroma[i + d], chroma[j + d]);
      if (s / len > best) best = s / len;
    }
    out[i] = best;
  }
  for (let i = n - len + 1; i < n; i++) out[i] = out[n - len] ?? 0;
  return out;
}

/** Per-window feature values (0..1 after normalising across the clip's candidate windows). */
export function windowFeatures(a, windowSec, { edgeSec = 1.5, liftSec = 3 } = {}) {
  const win = Math.max(1, Math.round(windowSec / a.hopSec)), back = Math.round(liftSec / a.hopSec);
  const [lo, hi] = range(a.frames, win, Math.round(edgeSec / a.hopSec));
  const P = k => prefix(a[k]);
  const pr = P('rms'), pf = P('flux'), pb = P('bright'), pp = P('repeat');
  const mean = (p, s, e) => (p[e] - p[s]) / Math.max(1, e - s);
  // Loudness and lift are judged in decibels, like ears do: energy spans the top 12 dB of the clip,
  // lift reaches 1 at +6 dB over the preceding 3 s. The other features are scaled within the clip.
  const dB = v => 20 * Math.log10(v + 1e-9);
  const rows = [];
  for (let s = lo; s <= hi; s++) {
    const e = s + win;
    // Lift compares the window's first second with the 3 s before it: high when the window opens on a "kick-in".
    const inside = dB(mean(pr, s, e)), opening = dB(mean(pr, s, Math.min(e, s + Math.round(1 / a.hopSec))));
    const before = s > 0 ? dB(mean(pr, Math.max(0, s - back), s)) : opening;
    rows.push({ start: s, repeat: mean(pp, s, e), energy: inside, lift: Math.min(1, Math.max(0, (opening - before) / 6)), activity: mean(pf, s, e), bright: mean(pb, s, e) });
  }
  const top = Math.max(...rows.map(r => r.energy));
  for (const r of rows) r.energy = Math.min(1, Math.max(0, (r.energy - top + 12) / 12));
  for (const k of ['repeat', 'activity', 'bright']) {
    const max = Math.max(1e-12, ...rows.map(r => r[k]));
    const min = Math.min(...rows.map(r => r[k]));
    for (const r of rows) r[k] = max - min < 1e-9 ? 0.5 : (r[k] - min) / (max - min);
  }
  return rows;
}

/** Returns { offset, features } for the best window under the given weights. */
export function pickHook(samples, sampleRate, windowSec, { weights = DEFAULT_WEIGHTS, randomness = 0.3, rng = Math.random, analysis } = {}) {
  const a = analysis ?? analyzeClip(samples, sampleRate);
  if (a.frames <= Math.round(windowSec / a.hopSec)) return { offset: 0, features: null };
  const rows = windowFeatures(a, windowSec);
  const scored = rows.map(r => [r.start, FEATURES.reduce((s, k) => s + (weights[k] ?? 0) * r[k], 0)]).sort((x, y) => y[1] - x[1]);
  const start = choose(scored, randomness, rng);
  const row = rows.find(r => r.start === start);
  return { offset: +(start * a.hopSec).toFixed(2), features: Object.fromEntries(FEATURES.map(k => [k, +row[k].toFixed(3)])) };
}

// ---------- helpers ----------
function range(frames, win, edge) {
  let lo = edge, hi = frames - win - edge;
  if (hi < lo) { lo = 0; hi = frames - win; }
  return [lo, Math.max(lo, hi)];
}

/** Weighted pick among the top slice of ranked [start, score] pairs; more randomness = wider slice. */
function choose(ranked, randomness, rng) {
  const k = Math.max(1, Math.round(ranked.length * (0.02 + 0.15 * randomness)));
  const top = ranked.slice(0, k);
  const total = top.reduce((a, [, v]) => a + Math.max(v, 0), 0);
  if (total <= 0) return top[0][0];
  let r = rng() * total;
  for (const [s, v] of top) { r -= Math.max(v, 0); if (r <= 0) return s; }
  return top[0][0];
}

function prefix(a) {
  const p = new Float64Array(a.length + 1);
  for (let i = 0; i < a.length; i++) p[i + 1] = p[i] + a[i];
  return p;
}

/** In-place radix-2 FFT. */
export function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = -2 * Math.PI / len, wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const ar = re[i + k + len / 2] * cr - im[i + k + len / 2] * ci, ai = re[i + k + len / 2] * ci + im[i + k + len / 2] * cr;
        re[i + k + len / 2] = re[i + k] - ar; im[i + k + len / 2] = im[i + k] - ai;
        re[i + k] += ar; im[i + k] += ai;
        const t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t;
      }
    }
  }
}

// ---------- sound fingerprint (taste map input) ----------
// 28 numbers per preview; layout must match AudioDescriptor.cs. Bump DESCRIPTOR_VERSION when this changes.
export const DESCRIPTOR_VERSION = 1;
const MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];   // Krumhansl key profiles
const MINOR = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

export function describeClip(samples, sampleRate) {
  const dec = Math.max(1, Math.floor(sampleRate / 11025)), sr = sampleRate / dec;
  const x = new Float32Array(Math.floor(samples.length / dec));
  for (let i = 0; i < x.length; i++) { let s = 0; for (let k = 0; k < dec; k++) s += samples[i * dec + k]; x[i] = s / dec; }
  const N = 1024, hop = 512, half = N / 2, hopSec = hop / sr;
  const frames = Math.max(0, Math.floor((x.length - N) / hop) + 1);
  const out = new Float32Array(28);
  if (frames < 8) return out;

  const hann = new Float64Array(N); for (let i = 0; i < N; i++) hann[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (N - 1));
  // 26 mel filters, 60 Hz – Nyquist.
  const mel = f => 2595 * Math.log10(1 + f / 700), imel = m => 700 * (10 ** (m / 2595) - 1);
  const NM = 26, lo = mel(60), hi = mel(sr / 2), edges = [];
  for (let i = 0; i < NM + 2; i++) edges.push(imel(lo + (hi - lo) * i / (NM + 1)) / (sr / 2) * half);
  const binPc = new Int8Array(half).fill(-1);
  for (let b = 1; b < half; b++) { const f = b * sr / N; if (f >= 55 && f <= 4000) binPc[b] = ((Math.round(12 * Math.log2(f / 440)) + 69) % 12 + 12) % 12; }

  const re = new Float64Array(N), im = new Float64Array(N);
  let prev = new Float64Array(half), cur = new Float64Array(half);
  const mfccSum = new Float64Array(12), mfccSq = new Float64Array(4), chroma = new Float64Array(12);
  const dbs = [], flux = [], cents = [];
  let used = 0, flatSum = 0, rollSum = 0, lowSum = 0, highSum = 0;
  const melE = new Float64Array(NM);
  for (let f = 0; f < frames; f++) {
    const off = f * hop; let e = 0;
    for (let i = 0; i < N; i++) { const v = x[off + i]; e += v * v; re[i] = v * hann[i]; im[i] = 0; }
    const rms = Math.sqrt(e / N);
    fft(re, im);
    let total = 0, wsum = 0, logSum = 0, low = 0, high = 0, fl = 0;
    for (let b = 1; b < half; b++) {
      const m = Math.hypot(re[b], im[b]); cur[b] = m;
      const p = m * m, fr = b * sr / N;
      total += p; wsum += fr * m; logSum += Math.log(p + 1e-12);
      if (fr < 200) low += p; else if (fr > 3000) high += p;
      fl += Math.max(0, m - prev[b]);
      if (binPc[b] >= 0) chroma[binPc[b]] += m;
    }
    flux.push(fl);
    [prev, cur] = [cur, prev];
    if (rms < 1e-4) continue;                         // silence says nothing about timbre
    used++;
    dbs.push(20 * Math.log10(rms));
    let msum = 0; for (let b = 1; b < half; b++) msum += prev[b];
    cents.push(msum > 0 ? wsum / msum / (sr / 2) : 0);
    flatSum += Math.exp(logSum / (half - 1)) / (total / (half - 1) + 1e-12);
    let acc = 0, roll = half - 1; for (let b = 1; b < half; b++) { acc += prev[b] * prev[b]; if (acc >= 0.85 * total) { roll = b; break; } }
    rollSum += roll / half; lowSum += low / (total + 1e-12); highSum += high / (total + 1e-12);
    for (let m = 0; m < NM; m++) {
      let s = 0; const a = edges[m], c = edges[m + 1], d = edges[m + 2];
      for (let b = Math.max(1, Math.floor(a)); b <= Math.min(half - 1, Math.ceil(d)); b++) {
        const w = b < c ? (b - a) / (c - a) : (d - b) / (d - c);
        if (w > 0) s += w * prev[b] * prev[b];
      }
      melE[m] = Math.log(s + 1e-10);
    }
    for (let k = 1; k <= 12; k++) {
      let s = 0; for (let m = 0; m < NM; m++) s += melE[m] * Math.cos(Math.PI * k * (m + 0.5) / NM);
      mfccSum[k - 1] += s; if (k <= 4) mfccSq[k - 1] += s * s;
    }
  }
  if (used < 4) return out;
  for (let k = 0; k < 12; k++) out[k] = mfccSum[k] / used;
  for (let k = 0; k < 4; k++) out[12 + k] = Math.sqrt(Math.max(0, mfccSq[k] / used - out[k] * out[k]));
  out[16] = tempo(flux, hopSec) / 100;
  const sortedDb = dbs.slice().sort((a, b) => a - b), q = p => sortedDb[Math.floor(p * (sortedDb.length - 1))];
  out[17] = dbs.reduce((a, b) => a + b, 0) / dbs.length;
  out[18] = q(0.9) - q(0.1);
  const cm = cents.reduce((a, b) => a + b, 0) / cents.length;
  out[19] = cm; out[20] = Math.sqrt(cents.reduce((a, c) => a + (c - cm) ** 2, 0) / cents.length);
  out[21] = flatSum / used; out[22] = rollSum / used; out[23] = lowSum / used; out[24] = highSum / used;
  const fm = flux.reduce((a, b) => a + b, 0) / flux.length, fs = Math.sqrt(flux.reduce((a, v) => a + (v - fm) ** 2, 0) / flux.length);
  let peaks = 0; for (let i = 1; i + 1 < flux.length; i++) if (flux[i] > fm + fs && flux[i] >= flux[i - 1] && flux[i] > flux[i + 1]) peaks++;
  out[25] = peaks / (flux.length * hopSec);
  const csum = chroma.reduce((a, b) => a + b, 0) || 1, c = Array.from(chroma, v => v / csum);
  const corr = (prof, rot) => { let s = 0; for (let i = 0; i < 12; i++) s += c[(i + rot) % 12] * prof[i]; return s; };
  let bestMaj = -Infinity, bestMin = -Infinity;
  for (let r = 0; r < 12; r++) { bestMaj = Math.max(bestMaj, corr(MAJOR, r)); bestMin = Math.max(bestMin, corr(MINOR, r)); }
  out[26] = bestMaj - bestMin;
  out[27] = -c.reduce((a, v) => a + (v > 0 ? v * Math.log(v) : 0), 0) / Math.log(12);
  return out;
}

/** Tempo in BPM (60–180) from the autocorrelation of the onset envelope. */
export function tempo(flux, hopSec) {
  const n = flux.length, mean = flux.reduce((a, b) => a + b, 0) / Math.max(1, n);
  const v = flux.map(f => f - mean);
  let best = 0, bestLag = 0;
  const minLag = Math.max(1, Math.floor(60 / 180 / hopSec)), maxLag = Math.ceil(60 / 60 / hopSec);
  for (let lag = minLag; lag <= maxLag && lag < n; lag++) {
    let s = 0; for (let i = 0; i + lag < n; i++) s += v[i] * v[i + lag];
    s /= (n - lag);
    if (s > best) { best = s; bestLag = lag; }
  }
  return bestLag ? 60 / (bestLag * hopSec) : 0;
}
