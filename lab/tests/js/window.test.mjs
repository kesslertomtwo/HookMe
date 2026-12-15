// node --test tests/js/window.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickWindow, mixdown, pickHook, analyzeClip, repetition, fft, windowFeatures, FEATURES } from '../../src/HookMe/wwwroot/window.js';

const RATE = 8000;
// 30 s clip: quiet everywhere except a loud "chorus" from `loudAt` to `loudAt+5` seconds.
function clip(loudAt, secs = 30) {
  const a = new Float32Array(RATE * secs);
  for (let i = 0; i < a.length; i++) {
    const t = i / RATE;
    a[i] = Math.sin(2 * Math.PI * 220 * t) * (t >= loudAt && t < loudAt + 5 ? 0.9 : 0.1);
  }
  return a;
}

// ---------- v1 baseline ----------
test('v1 finds the loud section', () => {
  const start = pickWindow(clip(18), RATE, 4, { randomness: 0, rng: () => 0 });
  assert.ok(start >= 17.5 && start <= 19.5, `start ${start}`);
});

test('v1 skips the fade-in edge even when the opening is loud', () => {
  assert.ok(pickWindow(clip(0), RATE, 4, { randomness: 0, rng: () => 0 }) >= 1.5);
});

test('v1 randomness varies the pick but stays near the peak', () => {
  let seed = 1; const rng = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const picks = new Set();
  for (let i = 0; i < 40; i++) {
    const s = pickWindow(clip(12), RATE, 3, { randomness: 1, rng });
    picks.add(s);
    assert.ok(s >= 8 && s <= 15, `pick ${s}`);
  }
  assert.ok(picks.size > 1);
});

test('v1 short clip returns 0 and window always fits', () => {
  assert.equal(pickWindow(new Float32Array(RATE * 2), RATE, 4), 0);
  assert.ok(pickWindow(clip(26, 30), RATE, 5, { randomness: 0, rng: () => 0 }) + 5 <= 30);
});

test('mixdown averages channels', () => {
  assert.deepEqual([...mixdown([Float32Array.from([1, 0]), Float32Array.from([0, 1])])], [0.5, 0.5]);
});

// ---------- v2 hook finder ----------
test('fft puts a pure tone in the right bin', () => {
  const N = 1024, re = new Float64Array(N), im = new Float64Array(N);
  for (let i = 0; i < N; i++) re[i] = Math.sin(2 * Math.PI * 64 * i / N);
  fft(re, im);
  let best = 0;
  for (let b = 1; b < N / 2; b++) if (Math.hypot(re[b], im[b]) > Math.hypot(re[best], im[best])) best = b;
  assert.equal(best, 64);
});

// A "song": 1-second notes from a pseudo-random melody, with a 3-second riff (C5-E5-G5) at 6 s and again
// at 20 s, and a louder but non-repeating burst of random notes at 13–16 s.
const NOTE = m => 440 * 2 ** ((m - 69) / 12);
function song({ riffAt = [6, 20], burstAt = 13, burstGain = 0.9, baseGain = 0.45 } = {}) {
  const secs = 30, a = new Float32Array(RATE * secs);
  let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const melody = Array.from({ length: secs }, () => 55 + Math.floor(rnd() * 24));
  const riff = [72, 76, 79];
  for (let s = 0; s < secs; s++) {
    let m = melody[s], g = baseGain;
    for (const r of riffAt) if (s >= r && s < r + 3) m = riff[s - r];
    if (s >= burstAt && s < burstAt + 3) { m = 50 + Math.floor(rnd() * 30); g = burstGain; }
    const f = NOTE(m);
    for (let i = 0; i < RATE; i++) a[s * RATE + i] = g * Math.sin(2 * Math.PI * f * (i / RATE));
  }
  return a;
}

test('repetition is highest where the riff comes back', () => {
  const an = analyzeClip(song(), RATE);
  const avg = (s, e) => { let t = 0; for (let f = s * 10; f < e * 10; f++) t += an.repeat[f]; return t / ((e - s) * 10); };
  assert.ok(avg(6, 8) > avg(13, 15) + 0.1, `riff ${avg(6, 8).toFixed(2)} vs burst ${avg(13, 15).toFixed(2)}`);
  assert.ok(avg(20, 22) > avg(13, 15) + 0.1);
});

test('v2 picks the repeated riff where v1 picks the loudest bit', () => {
  const s = song();
  const v1 = pickWindow(s, RATE, 3, { randomness: 0, rng: () => 0 });
  assert.ok(v1 >= 12 && v1 <= 14, `v1 ${v1}`);
  const { offset, features } = pickHook(s, RATE, 3, { randomness: 0, rng: () => 0 });
  assert.ok((offset >= 5.5 && offset <= 7) || (offset >= 19.5 && offset <= 21), `v2 ${offset}`);
  assert.deepEqual(Object.keys(features), FEATURES);
  assert.ok(features.repeat > 0.7);
});

test('weights steer the pick: energy-only behaves like loudness', () => {
  const { offset } = pickHook(song(), RATE, 3, { randomness: 0, rng: () => 0, weights: { energy: 1 } });
  assert.ok(offset >= 12 && offset <= 14, `energy-only ${offset}`);
});

test('lift rewards the moment a section kicks in', () => {
  const a = new Float32Array(RATE * 30);
  for (let i = 0; i < a.length; i++) { const t = i / RATE; a[i] = Math.sin(2 * Math.PI * 330 * t) * (t < 15 ? 0.2 : 0.6); }
  const rows = windowFeatures(analyzeClip(a, RATE), 3);
  const best = rows.reduce((x, y) => (y.lift > x.lift ? y : x));
  assert.ok(Math.abs(best.start / 10 - 15) <= 1, `lift peak at ${best.start / 10}s`);
});

test('repetition handles tiny inputs', () => {
  assert.equal(repetition([], 10, 15).length, 0);
  assert.deepEqual([...repetition([new Float64Array(12)], 10, 15)], [0]);
});

test('analysis is fast enough for a phone (30 s at 44.1 kHz)', () => {
  const a = new Float32Array(44100 * 30);
  for (let i = 0; i < a.length; i++) a[i] = Math.sin(i / 7) * 0.3;
  const t = performance.now();
  pickHook(a, 44100, 4);
  const ms = performance.now() - t;
  assert.ok(ms < 1500, `${ms.toFixed(0)} ms`);
});

// ---------- sound fingerprint ----------
import { describeClip, tempo } from '../../src/HookMe/wwwroot/window.js';

function clicks(bpm, secs = 20, rate = 22050) {
  const a = new Float32Array(rate * secs), period = Math.round(rate * 60 / bpm);
  for (let i = 0; i < a.length; i++) {
    const k = i % period;
    a[i] = k < 400 ? Math.sin(2 * Math.PI * 1000 * i / rate) * Math.exp(-k / 80) : 0.002 * Math.sin(i);
  }
  return a;
}

test('fingerprint has 28 finite numbers', () => {
  const v = describeClip(song(), RATE);
  assert.equal(v.length, 28);
  assert.ok([...v].every(Number.isFinite));
});

test('tempo finds 120 BPM in a click track', () => {
  const v = describeClip(clicks(120), 22050);
  assert.ok(Math.abs(v[16] * 100 - 120) < 6, `bpm ${v[16] * 100}`);
});

test('brighter sound has a higher spectral centroid', () => {
  const tone = f => { const a = new Float32Array(22050 * 10); for (let i = 0; i < a.length; i++) a[i] = 0.4 * Math.sin(2 * Math.PI * f * i / 22050); return a; };
  assert.ok(describeClip(tone(2500), 22050)[19] > describeClip(tone(300), 22050)[19]);
});

test('major chord reads more major than a minor chord', () => {
  const chord = notes => { const a = new Float32Array(22050 * 10); for (let i = 0; i < a.length; i++) a[i] = notes.reduce((s, m) => s + 0.2 * Math.sin(2 * Math.PI * 440 * 2 ** ((m - 69) / 12) * i / 22050), 0); return a; };
  const maj = describeClip(chord([60, 64, 67]), 22050)[26], min = describeClip(chord([60, 63, 67]), 22050)[26];
  assert.ok(maj > min, `major ${maj.toFixed(3)} vs minor ${min.toFixed(3)}`);
});

test('silence gives zeros, not NaN', () => {
  assert.ok([...describeClip(new Float32Array(22050 * 5), 22050)].every(x => x === 0));
});
