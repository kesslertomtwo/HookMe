// Fingerprint check in the browser (web 3.0): port of Calibration.cs. Songs people put in the same public playlist
// should have closer sound fingerprints than random pairs, if the fingerprint captures taste at all. Measured as AUC
// (50 % = no signal) on same-playlist pairs by different artists vs cross-playlist pairs; per-dimension weights are
// learned on half the playlists and scored on the other half; the held-out result sets how much the taste map trusts
// sound before it knows a listener.
import { DefaultParams } from './taste.js';
import { AUDIO_VERSION, AUDIO_LENGTH } from './store.js';
import { artistKey } from './model.js';
import { Prefetcher } from './prefetch.js';

export const NAMES = ['timbre 1', 'timbre 2', 'timbre 3', 'timbre 4', 'timbre 5', 'timbre 6', 'timbre 7', 'timbre 8', 'timbre 9', 'timbre 10', 'timbre 11', 'timbre 12',
  'timbre movement 1', 'timbre movement 2', 'timbre movement 3', 'timbre movement 4',
  'tempo', 'loudness', 'dynamics', 'brightness', 'brightness variation', 'noisiness', 'rolloff', 'bass weight', 'treble weight',
  'rhythmic density', 'major/minor', 'harmonic complexity'];

export const QUERIES = ['chill', 'workout', 'party', 'sad', 'focus', 'rock', 'hip hop', 'jazz', 'country', 'latin', 'metal', 'classical',
  'indie', 'edm', 'rnb', 'reggae', 'folk', 'punk', 'lofi', 'soul', 'blues', 'kpop', 'ambient', 'disco'];

/** Small seeded generator (mulberry32), so a check gives the same numbers for the same songs. */
export function seeded(seed = 1) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

/** Sound weight for the taste map's default mix: 0.1 at no signal (AUC .5), up to 0.8 at AUC ≥ .75. */
export const trust = auc => Math.min(0.8, Math.max(0.1, 0.1 + (auc - 0.5) / 0.25 * 0.7));

const groupBy = (xs, f) => { const m = new Map(); for (const x of xs) { const k = f(x); if (!m.has(k)) m.set(k, []); m.get(k).push(x); } return m; };
const mean = xs => xs.reduce((a, b) => a + b, 0) / xs.length;

/** Fisher ratio per dimension (between-playlist / within-playlist variance) → weights with mean square 1, clamped .2–3. */
export function weights(s) {
  if (!s.length) return [];
  const d = s[0].z.length, groups = [...groupBy(s, x => x.playlist).values()].filter(g => g.length >= 3), w = new Array(d);
  for (let k = 0; k < d; k++) {
    const grand = mean(s.map(x => x.z[k]));
    let between = 0, within = 0;
    for (const g of groups) { const m = mean(g.map(x => x.z[k])); between += g.length * (m - grand) ** 2; for (const x of g) within += (x.z[k] - m) ** 2; }
    w[k] = Math.sqrt(Math.max(0, between / Math.max(1e-9, within)));
  }
  const ms = Math.sqrt(mean(w.map(x => x * x)));
  return w.map(x => (ms < 1e-9 ? 1 : Math.min(3, Math.max(0.2, x / ms))));
}

/** P(similarity of a same-playlist, different-artist pair > a cross-playlist pair). Ties count half. */
export function pairAuc(s, sim, rng, pairs = 6000) {
  const lists = [...groupBy(s, x => x.playlist).values()].filter(g => g.length >= 2);
  if (lists.length < 2) return 0.5;
  const r = n => Math.floor(rng() * n);
  let wins = 0, n = 0;
  for (let t = 0; t < pairs * 4 && n < pairs; t++) {
    const g = lists[r(lists.length)], x = g[r(g.length)], y = g[r(g.length)];
    if (x === y || x.artist === y.artist) continue;
    const h = lists[r(lists.length)];
    if (h === g) continue;
    const z = h[r(h.length)], within = sim(x, y), across = sim(x, z);
    wins += within > across ? 1 : within === across ? 0.5 : 0;
    n++;
  }
  return n === 0 ? 0.5 : wins / n;
}

const dist = (a, b, w) => { let s = 0; for (let i = 0; i < a.length; i++) { const d = (a[i] - b[i]) * w[i]; s += d * d; } return Math.sqrt(s); };
const jaccard = (a, b) => { if (!a.length || !b.length) return 0; const i = a.filter(g => b.includes(g)).length; return i / (a.length + b.length - i); };
const r3 = x => Math.round(x * 1000) / 1000;

/** samples: [{ playlist, z: standardized fingerprint, artist, genres }] → the result the app stores and applies. */
export function evaluate(samples, seed = 1) {
  const rng = seeded(seed);
  const lists = [...new Set(samples.map(s => s.playlist))].sort();
  const half = new Set(lists.filter((_, i) => i % 2 === 0));
  const a = samples.filter(s => half.has(s.playlist)), b = samples.filter(s => !half.has(s.playlist));
  const ones = new Array(samples[0]?.z.length ?? 0).fill(1);
  const wa = weights(a), wb = weights(b);
  const heldOut = (pairAuc(b, (x, y) => -dist(x.z, y.z, wa), rng) + pairAuc(a, (x, y) => -dist(x.z, y.z, wb), rng)) / 2;
  const all = weights(samples);
  const telling = all.map((w, i) => ({ w, i })).sort((x, y) => y.w - x.w).slice(0, 5).map(x => NAMES[x.i] ?? `#${x.i}`);
  const raw = pairAuc(samples, (x, y) => -dist(x.z, y.z, ones), rng);
  const genre = pairAuc(samples, (x, y) => jaccard(x.genres, y.genres), rng);
  return { at: new Date().toISOString(), playlists: lists.length, tracks: samples.length, aucRaw: r3(raw), aucWeighted: r3(heldOut), aucGenre: r3(genre),
    audioTrust: r3(trust(Math.max(raw, heldOut))), weights: all, telling };
}

/**
 * Runs the check in the page: ~24 public playlists across styles and moods, up to 15 songs (different artists) from
 * each; previews are downloaded 12 at a time, the page fingerprints them (its normal analysis loop, these first), and
 * each clip is deleted once fingerprinted. About 350 previews (~150 MB), so it refuses to start on mobile data.
 */
export class CalibrationService {
  static Batch = 12; static PerList = 15; static MinSamples = 40; static IdleMs = 180_000; static TickMs = 1000;
  constructor(store, catalog, cache, prefetcher) {
    this.store = store; this.cat = catalog; this.cache = cache; this.pf = prefetcher;
    this.pending = new Set(); this.running = false; this.status = 'idle'; this.total = 0; this.done = 0;
    const prev = prefetcher.protected;
    prefetcher.protected = () => { const k = prev(); for (const x of this.pending) k.add(x); return k; };
    prefetcher.analysisFirst = () => [...this.pending];
    if (store.calibration) this.apply(store.calibration);
  }

  get result() { return this.store.calibration ?? null; }
  view() { return { running: this.running, status: this.status, done: this.done, total: this.total, result: this.result }; }

  /** Uses a result: per-dimension fingerprint weights and the default trust in sound. */
  apply(r) {
    if (Array.isArray(r?.weights) && r.weights.length === AUDIO_LENGTH) this.store.audioWeights = r.weights;
    if (Number.isFinite(r?.audioTrust)) DefaultParams.audioVar = r.audioTrust;
  }

  hasAudio(key) { const t = this.store.tracks.get(key); return !!t && t.audio != null && t.audioVersion === AUDIO_VERSION; }

  /** Starts in the background; returns at once. opts.nav: for the mobile-data check (tests pass a fake). */
  start(opts = {}) {
    if (this.running) return this.view();
    if (Prefetcher.onMobileData(opts.nav)) throw Object.assign(new Error('The fingerprint check downloads about 150 MB of previews. Run it on Wi-Fi.'), { status: 409 });
    this.running = true; this.status = 'finding public playlists'; this.total = 0; this.done = 0;
    this.job = this.#run().catch(e => { this.status = `stopped: ${e.message ?? e}`; }).finally(() => {
      for (const k of this.pending) this.cache.remove(k);
      this.pending.clear(); this.running = false; this.store.saveSoon(200);
    });
    return this.view();
  }

  async #run() {
    const st = this.store, sleep = ms => new Promise(r => setTimeout(r, ms));
    const calib = new Map(), cachedBefore = new Set(st.clips.keys());   // key → playlist id
    for (const q of QUERIES) {
      try {
        const pl = (await this.cat.searchPlaylists(q, 3)).find(p => ![...calib.values()].includes(p.id));
        if (!pl) continue;
        const seen = new Set(), list = [];
        for (const t of await this.cat.playlistTracks(pl.id, 30, [], null)) {
          const a = artistKey(t);
          if (seen.has(a) || calib.has(t.key)) continue;
          seen.add(a); list.push(t);
          if (list.length >= CalibrationService.PerList) break;
        }
        if (list.length < 5) continue;
        for (const t of list) {
          if (!st.tracks.has(t.key)) st.tracks.set(t.key, { ...t, source: 'calib:' + pl.id });   // never sampled, never playlisted
          calib.set(t.key, pl.id);
        }
      } catch { /* one search failing shouldn't stop the rest */ }
      this.status = `finding public playlists (${calib.size} songs)`;
    }
    const queue = [...calib.keys()].filter(k => !this.hasAudio(k));
    this.total = calib.size; this.done = calib.size - queue.length;
    let idle = Date.now();
    while ((queue.length || this.pending.size) && Date.now() - idle < CalibrationService.IdleMs) {
      while (queue.length && this.pending.size < CalibrationService.Batch) {
        const k = queue.shift(), t = st.tracks.get(k);
        try { if (await this.cache.ensure(t, 'US')) this.pending.add(k); else this.total--; } catch { this.total--; }
      }
      for (const k of [...this.pending]) {
        if (!this.hasAudio(k)) continue;
        this.pending.delete(k);
        if (!cachedBefore.has(k)) this.cache.remove(k);
        this.done++; idle = Date.now();
      }
      this.status = `fingerprinting ${this.done} of ${this.total} songs (keep HookMe open)`;
      await sleep(CalibrationService.TickMs);
    }
    const samples = [...calib].map(([k, pl]) => ({ t: st.tracks.get(k), pl })).filter(x => x.t && this.hasAudio(x.t.key))
      .map(x => ({ playlist: x.pl, z: st.audioStats.standardize(x.t.audio), artist: artistKey(x.t), genres: x.t.genres ?? [] })).filter(s => s.z);
    if (samples.length < CalibrationService.MinSamples) { this.status = `not enough fingerprints (${samples.length}); try again on Wi-Fi with the page open`; return; }
    const r = evaluate(samples);
    st.calibration = r;
    this.apply(r);
    st.log('calibration', { tracks: r.tracks, playlists: r.playlists, aucRaw: r.aucRaw, aucWeighted: r.aucWeighted, aucGenre: r.aucGenre, trust: r.audioTrust });
    await st.saveAll();
    this.status = 'done';
  }
}
