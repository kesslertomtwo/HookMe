// HookMe taste engine: browser port of lab/src/HookMe/Taste.cs + Acquisition.cs.
// Golden-vector tests (tests/engine.test.mjs) check it against the C# reference; keep the two in step.
//
// Item: { key, audio: number[]|null (standardized fingerprint), genres: number[], artistKey, pop: 0..1, year: int|null,
//         lang: string ('?' = unknown), ctx: {word: weight}|null }
// Track (for picking): { key, artistKey, genres: number[] }

export const UNKNOWN_LANG = '?';
export const Mood = { Any: 'Any', LowDark: 'LowDark', LowBright: 'LowBright', HighDark: 'HighDark', HighBright: 'HighBright' };
export const Vote = { Love: 'Love', Keep: 'Keep', NotThis: 'NotThis', KillGenre: 'KillGenre', Skip: 'Skip', Hooked: 'Hooked' };
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));

/** Running mean/std per fingerprint dimension (Welford), so fingerprints of different songs are comparable. */
export class FeatureStats {
  constructor(o = {}) { this.version = o.version ?? 0; this.n = o.n ?? 0; this.mean = o.mean ?? []; this.m2 = o.m2 ?? []; }
  add(x) {
    if (this.mean.length !== x.length) { this.mean = new Array(x.length).fill(0); this.m2 = new Array(x.length).fill(0); this.n = 0; }
    this.n++;
    for (let i = 0; i < x.length; i++) { const d = x[i] - this.mean[i]; this.mean[i] += d / this.n; this.m2[i] += d * (x[i] - this.mean[i]); }
  }
  standardize(x) {
    if (!x || x.length !== this.mean.length || this.n < 2) return null;
    return Array.from(x, (v, i) => { const sd = Math.sqrt(this.m2[i] / (this.n - 1)); return sd < 1e-9 ? 0 : clamp((v - this.mean[i]) / sd, -4, 4); });
  }
}

export const defaultParams = () => ({
  audioVar: 0.55, metaVar: 0.45, lengthScaleFactor: 0.25,
  wGenre: 0.25, wArtist: 0.35, wPop: 0.1, wEra: 0.1, wLang: 0.1, wContext: 0.3,
  moodOther: 0.7, moodAny: 0.85,
});
/** Global defaults; calibration may raise or lower audioVar. */
export const DefaultParams = defaultParams();

export function cosine(a, b) {
  let s = 0;
  for (const k in a) if (k in b) s += a[k] * b[k];
  return s;
}

export function normalCdf(z) {
  // Abramowitz–Stegun 7.1.26 (same as C#)
  const t = 1 / (1 + 0.3275911 * Math.abs(z) / Math.SQRT2);
  const erf = 1 - t * (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429)))) * Math.exp(-z * z / 2);
  return 0.5 * (1 + Math.sign(z) * erf);
}

/** Gaussian-process regression of how much a listener will like a song (−1..1), with uncertainty. */
export class TasteGP {
  /** obs: [{ x: Item, y, noise, mood }] */
  constructor(obs, prior, mood, p = null) {
    this.p = p ?? { ...DefaultParams };
    this.obs = [...obs];
    this.prior = prior;
    this.mood = mood;
    this.#fit();
  }
  get count() { return this.obs.length; }

  moodFactor(a, b) { return a === b ? 1 : (a === Mood.Any || b === Mood.Any) ? this.p.moodAny : this.p.moodOther; }

  itemKernel(a, b) {
    const p = this.p;
    let k = 0;
    if (a.audio && b.audio && a.audio.length === b.audio.length) {
      let d2 = 0;
      for (let i = 0; i < a.audio.length; i++) { const d = a.audio[i] - b.audio[i]; d2 += d * d; }
      k += p.audioVar * Math.exp(-d2 / (2 * p.lengthScaleFactor * a.audio.length));
    }
    let meta = 0;
    if (a.genres.length > 0 && b.genres.length > 0) {
      let inter = 0; for (const g of a.genres) if (b.genres.includes(g)) inter++;
      meta += p.wGenre * inter / (a.genres.length + b.genres.length - inter);
    }
    if (a.artistKey.length > 0 && a.artistKey === b.artistKey) meta += p.wArtist;
    meta += p.wPop * Math.exp(-(a.pop - b.pop) * (a.pop - b.pop) / 0.08);
    if (a.year != null && b.year != null) meta += p.wEra * Math.exp(-(a.year - b.year) * (a.year - b.year) / 200);
    if (a.lang !== UNKNOWN_LANG && a.lang === b.lang) meta += p.wLang;
    if (a.ctx && b.ctx) meta += p.wContext * cosine(a.ctx, b.ctx);
    return k + p.metaVar * meta;
  }

  #k(a, ma, b, mb) { return this.itemKernel(a, b) * this.moodFactor(ma, mb); }
  selfVar(a) {
    const p = this.p;
    return (a.audio ? p.audioVar : 0) + p.metaVar * ((a.genres.length > 0 ? p.wGenre : 0) + (a.artistKey.length > 0 ? p.wArtist : 0) + p.wPop
      + (a.year != null ? p.wEra : 0) + (a.lang !== UNKNOWN_LANG ? p.wLang : 0) + (a.ctx ? p.wContext : 0));
  }

  #fit() {
    const n = this.obs.length, o = this.obs;
    const A = Array.from({ length: n }, () => new Float64Array(n));
    for (let i = 0; i < n; i++) {
      for (let j = 0; j <= i; j++) A[i][j] = A[j][i] = this.#k(o[i].x, o[i].mood, o[j].x, o[j].mood);
      A[i][i] += o[i].noise + 1e-6;
    }
    this.L = cholesky(A);
    const r = o.map(ob => ob.y - this.prior(ob.x));
    const z = solveLower(this.L, r);
    this.alpha = solveUpperT(this.L, z);
    let lml = -0.5 * z.reduce((s, v) => s + v * v, 0) - n * 0.5 * Math.log(2 * Math.PI);
    for (let i = 0; i < n; i++) lml -= Math.log(this.L[i][i]);
    this.logMarginal = lml;
  }

  predict(x) {
    const n = this.obs.length;
    let mu = this.prior(x);
    if (n === 0) return { mu, sd: Math.sqrt(this.selfVar(x)) };
    const k = this.obs.map(o => this.#k(o.x, o.mood, x, this.mood));
    for (let i = 0; i < n; i++) mu += k[i] * this.alpha[i];
    const v = solveLower(this.L, k);
    let vr = this.selfVar(x);
    for (let i = 0; i < n; i++) vr -= v[i] * v[i];
    return { mu, sd: Math.sqrt(Math.max(vr, 1e-6)) };
  }

  /** "Pretend we'll hear this one": the mean stays, uncertainty nearby shrinks (batch diversity). */
  fantasize(x, noise = 0.15) {
    const { mu } = this.predict(x);
    return new TasteGP([...this.obs, { x, y: mu, noise, mood: this.mood }], this.prior, this.mood, this.p);
  }

  static MinVotesToAdapt = 12;
  static Mixes = [[0.55, 0.45, 0.3], [0.8, 0.3, 0.1], [0.3, 0.6, 0.8], [0.55, 0.45, 0.0], [0.2, 0.7, 0.4]];

  /** Picks the sound/crowd/label mix that best explains this listener's votes (max marginal likelihood). */
  static fitted(obs, prior, mood) {
    const first = new TasteGP(obs, prior, mood, { ...DefaultParams });
    if (obs.length < TasteGP.MinVotesToAdapt) return first;
    let best = null;
    for (const [audio, meta, ctx] of TasteGP.Mixes.slice(1)) {
      const g = new TasteGP(obs, prior, mood, { ...DefaultParams, audioVar: audio, metaVar: meta, wContext: ctx });
      if (!best || g.logMarginal > best.logMarginal) best = g;
    }
    return first.logMarginal > best.logMarginal ? first : best;   // C# MaxBy: earliest maximum wins, and "first" comes last there
  }

  /** Probability of at least "keep" (latent value above 0.25). */
  static pLike({ mu, sd }) { return normalCdf((mu - 0.25) / Math.sqrt(sd * sd + 0.04)); }

  static reward(v) {
    switch (v) { case 'Hooked': return 1.0; case 'Love': return 0.75; case 'Keep': return 0.4; case 'NotThis': return -0.5; case 'KillGenre': return -0.9; default: return -0.15; }
  }

  /** Quick gut calls are trusted more; old sessions fade; skips are vague. */
  static noise(v, reactionMs, sampleMs, runsAgo) {
    const base = v === 'Skip' ? 0.6 : 0.12 * (0.6 + 0.8 * Math.min(1.5, reactionMs <= 0 || sampleMs <= 0 ? 0.6 : reactionMs / sampleMs));
    return base * (1 + 0.15 * Math.max(0, runsAgo));
  }
}

function cholesky(A) {
  const n = A.length, L = Array.from({ length: n }, () => new Float64Array(n));
  for (let i = 0; i < n; i++)
    for (let j = 0; j <= i; j++) {
      let s = A[i][j];
      const Li = L[i], Lj = L[j];
      for (let k = 0; k < j; k++) s -= Li[k] * Lj[k];
      if (i === j) Li[i] = Math.sqrt(Math.max(s, 1e-9)); else Li[j] = s / Lj[j];
    }
  return L;
}
function solveLower(L, b) {
  const n = b.length, x = new Float64Array(n);
  for (let i = 0; i < n; i++) { let s = b[i]; const Li = L[i]; for (let k = 0; k < i; k++) s -= Li[k] * x[k]; x[i] = s / Li[i]; }
  return x;
}
function solveUpperT(L, b) {
  const n = b.length, x = new Float64Array(n);
  for (let i = n - 1; i >= 0; i--) { let s = b[i]; for (let k = i + 1; k < n; k++) s -= L[k][i] * x[k]; x[i] = s / L[i][i]; }
  return x;
}

// ---------------- acquisition: which samples to play next ----------------

export const Phase = { Probe: 'Probe', Focus: 'Focus', Guard: 'Guard', Explore: 'Explore' };
export const GenreWindow = 8;
export const genreCap = range => Math.round(4 - 2 * clamp(range, 0, 1));
export const probeFraction = (adventure, history) => (0.15 + 0.2 * clamp(adventure, 0, 1)) / (1 + history / 60);
/** ctx: { progress, adventure, playlistLength, recentPositives: bool[], historyCount, recentGenres?: number[][], range = .5, rng?: () => number,
 *        disliked?: Set<genre> (web only: genres the listener has clearly turned down; see pick) } */
export const exploreChance = c => clamp((0.55 - 0.6 * c.progress) / (1 + c.historyCount / 40), 0.08, 0.55) * (0.6 + 0.8 * clamp(c.adventure, 0, 1));

export function phaseFor(c) {
  const r = c.recentPositives;
  if (r.length >= 4 && r.slice(-4).filter(Boolean).length <= 1) return Phase.Guard;
  if (c.progress < probeFraction(c.adventure, c.historyCount)) return Phase.Probe;
  if (r.length >= 5 && r.slice(-5).every(Boolean)) return Phase.Explore;
  return Phase.Focus;
}

/**
 * Joint value of a song for a group: soft-min over listeners ("it has to work for everyone"), exact when all agree.
 * For two listeners this equals the C# Joint.
 */
export function joint(p) {
  if (p.length === 1) return p[0];
  const t = 0.15;
  const m = Math.min(...p.map(x => x.mu));                    // shift for numerical safety; cancels out
  const w = p.map(x => Math.exp(-(x.mu - m) / t)), z = w.reduce((a, b) => a + b, 0);
  const mu = m - t * Math.log(z / p.length);
  let v = 0; for (let i = 0; i < p.length; i++) { const g = w[i] / z; v += g * g * p[i].sd * p[i].sd; }
  return { mu, sd: Math.sqrt(v) };
}

/**
 * Group rule for 3–5 people (web 3.1, chosen in tests/sim_group.mjs). g = { lambda, champion, veto }:
 *  - lambda 0 = consensus (soft-min, exactly joint());
 *  - lambda 1 = "champions": the slot goes to the member the session has served least (g.champion), as long as
 *    nobody is predicted to hate the song (every mu ≥ veto; otherwise .vetoed, and pick() ranks it last);
 *  - in between: a mix of the two ("Crowd-pleaser ↔ Everyone gets their song").
 */
export const GroupVeto = -0.2;
export function groupJoint(p, g) {
  const soft = joint(p);
  if (!g || p.length < 2) return soft;
  const lam = clamp(g.lambda ?? 0, 0, 1), veto = g.veto ?? GroupVeto;
  const vetoed = lam > 0 && p.some(x => x.mu < veto);
  if (lam === 0) return soft;
  const c = p[clamp(g.champion ?? 0, 0, p.length - 1)];
  return { mu: (1 - lam) * soft.mu + lam * c.mu, sd: (1 - lam) * soft.sd + lam * c.sd, vetoed };
}

/** The member served least so far (fewest positive votes this session); ties go round-robin by sample number. */
export function championOf(likes, turn = 0) {
  const n = likes.length, min = Math.min(...likes);
  for (let k = 0; k < n; k++) { const i = (turn + k) % n; if (likes[i] === min) return i; }
  return 0;
}

export function score(phase, j, bar, adventure) {
  switch (phase) {
    case Phase.Probe: return j.mu < -0.45 ? -Number.MAX_VALUE : j.sd + 0.3 * j.mu;
    case Phase.Guard: return j.mu - 0.3 * j.sd;
    case Phase.Explore: return j.mu < -0.45 ? -Number.MAX_VALUE : j.sd + 0.15 * j.mu;
    default: return (1.2 + 0.8 * adventure) * j.sd - Math.abs(j.mu - bar) + 0.4 * j.mu;
  }
}

export function bar(means, k) {
  const top = [...means].sort((a, b) => b - a).slice(0, Math.max(1, k));
  return Math.max(0.25, top.length === 0 ? 0.25 : top[top.length - 1]);
}

const round3 = x => Math.round(x * 1000) / 1000;

/**
 * Picks n tracks from pool. models: one TasteGP per listener. Returns { picks, phase, trace } where trace explains each pick.
 * Variety rules (v0.8): a genre may take at most genreCap(range) of any 8 samples; repeats cost (0.05 + 0.1·range);
 * in Focus/Explore some picks use Probe scoring (exploreChance), never during the fun guard.
 */
export function pick(pool, n, models, itemOf, c) {
  const phase = phaseFor(c), picks = [], trace = [];
  if (pool.length === 0 || n <= 0) return { picks, phase, trace };
  const items = pool.map(t => ({ t, x: itemOf(t) }));
  let gps = [...models];
  const J = p => (c.group ? groupJoint(p, c.group) : joint(p));
  const theBar = bar(items.map(i => J(gps.map(g => g.predict(i.x))).mu), c.playlistLength);
  const artists = new Set();
  const window = (c.recentGenres ?? []).slice(-(GenreWindow - 1)).map(g => [...g]);
  const cap = genreCap(c.range ?? 0.5), range = c.range ?? 0.5, disliked = c.disliked?.size ? c.disliked : null;
  for (let round = 0; round < n && items.length > 0; round++) {
    const mode = (phase === Phase.Focus || phase === Phase.Explore) && c.rng && c.rng() < exploreChance(c) ? Phase.Probe : phase;
    const counts = new Map();
    for (const gs of window) for (const g of gs) counts.set(g, (counts.get(g) ?? 0) + 1);
    // Tiers (web 1.3): 0 = free, 1 = genre capped, 2 = a genre the listener has clearly turned down, 3 = both.
    // A capped genre the listener likes beats filling the slot with one they keep rejecting; a turned-down genre
    // comes back only when nothing else is on hand. Without ctx.disliked this is exactly the C# rule (golden vectors).
    let best = -1, bestScore = -Infinity, bestTier = 4, bestCapped = true;
    for (let i = 0; i < items.length; i++) {
      const j = J(gps.map(g => g.predict(items[i].x)));
      const genres = items[i].t.genres;
      let repeats = 0, capped = false;
      for (const g of genres) { const k = counts.get(g) ?? 0; repeats += k; if (k >= cap) capped = true; }
      const tier = ((disliked && genres.length > 0 && genres.every(g => disliked.has(g))) || j.vetoed ? 2 : 0) + (capped ? 1 : 0);
      const s = score(mode, j, theBar, c.adventure) - (artists.has(items[i].t.artistKey) ? 0.3 : 0) - (0.05 + 0.1 * range) * repeats;
      if (best < 0 || tier < bestTier || (tier === bestTier && s > bestScore)) { bestScore = s; best = i; bestTier = tier; bestCapped = capped; }
    }
    if (best < 0) break;
    const chosen = items[best];
    const preds = gps.map(g => g.predict(chosen.x)), jc = J(preds);
    let rep = 0; for (const g of chosen.t.genres) rep += counts.get(g) ?? 0;
    trace.push({ key: chosen.t.key, mode: mode === phase ? phase : `${phase}>Probe`, mu: round3(jc.mu), sd: round3(jc.sd),
      p: preds.map(p => round3(TasteGP.pLike(p))), score: round3(bestScore), capped: bestCapped, rep, ...(bestTier >= 2 ? { disliked: true } : {}) });
    picks.push(chosen.t);
    artists.add(chosen.t.artistKey);
    window.push([...chosen.t.genres]);
    if (window.length > GenreWindow - 1) window.shift();
    items.splice(best, 1);
    if (round + 1 < n) gps = gps.map(g => g.fantasize(chosen.x));
  }
  return { picks, phase, trace };
}

/** How much two listeners' musical worlds overlap: cosine of like-probabilities, plus songs both very likely enjoy. */
export function overlap(a, b, reference) {
  let ab = 0, aa = 0, bb = 0, shared = 0;
  for (const x of reference) {
    const pa = TasteGP.pLike(a.predict(x)), pb = TasteGP.pLike(b.predict(x));
    ab += pa * pb; aa += pa * pa; bb += pb * pb;
    if (pa * pb >= 0.5) shared++;
  }
  return { overlap: aa === 0 || bb === 0 ? 0 : ab / Math.sqrt(aa * bb), shared };
}

/** Settings-based prior: most random music isn't your thing; loved genres and your popularity taste lift it. */
/** Artists the listener named to start from (and their neighbours) get the same lift as a loved genre. */
export const priorFor = s => {
  const seeds = new Set((s.seedArtists ?? []).map(a => a.id)), decades = new Set(s.decades ?? []);
  return x => -0.15 + (x.genres.some(g => s.lovedGenres.includes(g)) ? 0.3 : 0) + (x.seed && seeds.has(x.seed) ? 0.3 : 0)
    + (decades.size && x.year != null && decades.has(Math.floor(x.year / 10) * 10) ? 0.2 : 0) + 0.4 * (0.5 - Math.abs(x.pop - s.popularity));
};
