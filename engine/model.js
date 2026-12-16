// Data model and Beta-belief preference model: port of Models.cs, Preference.cs, Selector.cs (scoring, session size)
// and Convergence.cs. Tracks are plain JSON objects (camelCase of the C# Track); sets become arrays when stored.
import { detect, allowed, UNKNOWN } from './lang.js';

export const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
export const VERSION = '3.1-web';

/** Lowercase letters/digits only, featured-artist and bracket noise removed (ItunesPreviews.Norm). */
export function norm(s) {
  if (!s) return '';
  s = s.toLowerCase();
  for (const cut of [' (', ' [', ' feat', ' ft.', ' - ']) { const i = s.indexOf(cut); if (i > 0) s = s.slice(0, i); }
  return [...s].filter(c => /[\p{L}\p{N}]/u.test(c)).join('');
}

// ---------- track helpers ----------
const langCache = new Map();
export const artistKey = t => norm(t.artist) || t.artistId || '';
/** Same song from two sources (Apple it:, Deezer dz:) has two keys; this identity matches them. */
export const songId = t => `${artistKey(t)}|${norm(t.title)}`;
export function language(t) {
  const k = `${t.title}\u0001${t.album ?? ''}`;
  let l = langCache.get(k);
  if (l === undefined) { l = detect(t.title, t.album); if (langCache.size > 50000) langCache.clear(); langCache.set(k, l); }
  return l;
}
/** 0 = obscure, 1 = superstar. Log-scaled so the long tail is usable. */
export const popularity = t => !(t.rank > 0) ? 0.5 : clamp(Math.log10(t.rank + 1) / 6, 0, 1);
export const langAllowed = (t, s) => allowed(language(t), s);

export function newTrack(o) {
  return {
    key: o.key, title: o.title ?? '', artist: o.artist ?? '', artistId: o.artistId ?? '', album: o.album ?? '',
    isrc: o.isrc ?? null, previewUrl: o.previewUrl ?? null, rank: o.rank ?? 0, year: o.year ?? null,
    genres: [...new Set(o.genres ?? [])], source: o.source ?? '', seedArtist: o.seedArtist ?? null,
    audio: o.audio ?? null, audioVersion: o.audioVersion ?? 0,
    // true = explicit lyrics, false = clean, null = not known yet; explicitChecked = we looked and this is the answer.
    explicit: typeof o.explicit === 'boolean' ? o.explicit : null, explicitChecked: !!o.explicitChecked,
  };
}

/** Decade of a year (1987 → 1980), or null. */
export const decadeOf = y => (y == null ? null : Math.floor(y / 10) * 10);

/** "Steering" songs: from the artists the listener named (web 2.5) or the decades they picked (web 2.9). */
export function steerOf(s) {
  const ids = new Set((s.seedArtists ?? []).map(a => a.id)), decades = new Set(s.decades ?? []);
  return t => (!!t.source?.startsWith('seed:') && ids.has(t.source.slice(5))) || (decades.size > 0 && decades.has(decadeOf(t.year)));
}
/** At most this share of samples are steering songs, so "more 80s" never means "only 80s". */
export const SteerShare = 0.5;

/** "Clean lyrics only": only songs known to be clean. Unknown counts as not clean (a child may be choosing). */
export const cleanOk = (t, s) => !s.cleanOnly || t.explicit === false;

export const Mood = { Any: 'Any', LowDark: 'LowDark', LowBright: 'LowBright', HighDark: 'HighDark', HighBright: 'HighBright' };
export const MOODS = Object.values(Mood);
export const VOTES = ['Love', 'Keep', 'NotThis', 'KillGenre', 'Skip', 'Hooked'];
export const isPositive = v => v === 'Love' || v === 'Keep' || v === 'Hooked';

/** Deezer's "Kids" genre. Kid mode always loves it. */
export const KIDS_GENRE = 95;

/** What a preset remembers (not who's listening, the region or the artists named). */
export const PRESET_KEYS = ['budgetMinutes', 'sampleSeconds', 'playlistLength', 'adventure', 'popularity', 'range', 'decades', 'lovedGenres', 'hatedGenres', 'cleanOnly', 'languages', 'allowUnknownLanguage'];

export function defaultSettings() {
  return {
    sampleSeconds: 4, budgetMinutes: 2.5, playlistLength: 30, adventure: 0.35, popularity: 0.5, range: 0.5,
    blind: false, cleanOnly: true, compareHookFinders: true, algorithm: 'taste', lovedGenres: [], hatedGenres: [],
    country: 'US', languages: [], allowUnknownLanguage: true, cacheCapMb: 250, kid: false, seedArtists: [], decades: [], presets: [], wifiOnly: false,
    groupMix: 0.5,   // web 3.1: 0 = crowd-pleaser (soft-min), 1 = everyone gets their song (tests/sim_group.mjs)
  };
}

/** Same clamps as PUT /api/profiles/{id}/settings in Program.cs. */
export function cleanSettings(s, knownLangs) {
  const d = defaultSettings();
  s = { ...d, ...s };
  s.sampleSeconds = clamp(+s.sampleSeconds || d.sampleSeconds, 2, 10);
  s.budgetMinutes = clamp(+s.budgetMinutes || d.budgetMinutes, 1, 20);
  s.playlistLength = clamp(Math.round(+s.playlistLength || d.playlistLength), 5, 100);
  for (const k of ['adventure', 'popularity', 'range']) s[k] = clamp(Number.isFinite(+s[k]) ? +s[k] : d[k], 0, 1);
  s.cacheCapMb = clamp(+s.cacheCapMb || d.cacheCapMb, 50, 5000);
  s.hatedGenres = [...new Set((s.hatedGenres ?? []).map(Number))];
  s.lovedGenres = [...new Set((s.lovedGenres ?? []).map(Number))].filter(g => !s.hatedGenres.includes(g));
  s.country = typeof s.country === 'string' && /^[a-z]{2}$/i.test(s.country) ? s.country.toUpperCase() : 'US';
  s.languages = [...new Set((s.languages ?? []).filter(l => knownLangs.includes(l)))];
  s.algorithm = 'taste';   // the web app ships the taste map only; "classic" stays in the lab
  s.blind = !!s.blind; s.cleanOnly = s.cleanOnly !== false; s.compareHookFinders = !!s.compareHookFinders; s.allowUnknownLanguage = !!s.allowUnknownLanguage;
  // Quick start (web 2.5): up to 5 artists the listener named, as { id, name } from the artist search.
  s.seedArtists = (Array.isArray(s.seedArtists) ? s.seedArtists : []).filter(a => a && /^[\w:-]{1,40}$/.test(String(a.id)) && typeof a.name === 'string' && a.name.trim())
    .map(a => ({ id: String(a.id), name: a.name.trim().slice(0, 80) })).filter((a, i, all) => all.findIndex(b => b.id === a.id) === i).slice(0, 5);
  // Decade steering (web 2.9): decades the listener wants more of, e.g. [1970, 1980].
  s.decades = [...new Set((Array.isArray(s.decades) ? s.decades : []).map(Number).filter(d => d >= 1950 && d <= 2020 && d % 10 === 0))].sort();
  s.wifiOnly = !!s.wifiOnly;
  s.groupMix = clamp(Number.isFinite(+s.groupMix) ? +s.groupMix : d.groupMix, 0, 1);
  // Presets (web 2.9): named bundles of mood + run settings, e.g. "Car with kids". Up to 8.
  s.presets = (Array.isArray(s.presets) ? s.presets : []).filter(p => p && typeof p.name === 'string' && p.name.trim()).slice(0, 8).map(p => {
    const c = cleanSettings({ ...(p.s ?? {}), presets: [], kid: false }, knownLangs);   // kid rules apply to the profile, not the preset
    return { name: p.name.trim().slice(0, 30), mood: MOODS.includes(p.mood) ? p.mood : 'Any', s: Object.fromEntries(PRESET_KEYS.map(k => [k, c[k]])) };
  });
  // Kid mode (web 2.4): clean lyrics, kids' music loved, short runs and playlists. Forced here so every part of the
  // engine sees the same rules; turning kid mode off leaves these values for the grown-up to change.
  s.kid = !!s.kid;
  if (s.kid) {
    s.cleanOnly = true; s.blind = false;
    s.hatedGenres = s.hatedGenres.filter(g => g !== KIDS_GENRE);
    s.lovedGenres = [...new Set([...s.lovedGenres, KIDS_GENRE])];
    s.budgetMinutes = Math.min(s.budgetMinutes, 3);
    s.playlistLength = Math.min(s.playlistLength, 20);
  }
  return s;
}

/** How many samples fit the time budget, given how fast this person usually decides. */
export function sessionSize(s, avgDecisionMs) {
  const per = Math.max(s.sampleSeconds, avgDecisionMs / 1000) + 0.6;
  return clamp(Math.floor(s.budgetMinutes * 60 / per), 8, 120);
}

// ---------- preference model (Beta beliefs per feature) ----------
export const GLOBAL = '*';
export const popBucket = p => clamp(Math.trunc(p * 5), 0, 4);

export function features(t) {
  const f = t.genres.map(g => `g:${g}`);
  const ak = artistKey(t);
  if (ak) f.push(`a:${ak}`);
  f.push(`p:${popBucket(popularity(t))}`);
  if (t.year != null) f.push(`e:${Math.trunc(t.year / 10) * 10}`);
  const l = language(t);
  if (l !== UNKNOWN) f.push(`l:${l}`);
  return f;
}

/** Fast answers carry more weight: a thumbs-up a quarter of the way into the clip is a gut call. */
export function reactionWeight(ms, sampleMs) {
  if (ms <= 0 || sampleMs <= 0) return 1;
  return clamp(1.5 - 0.6 * (ms / sampleMs), 0.6, 1.5);
}

/** (successes, failures) added to a feature for a vote. */
export function delta(kind, v, w) {
  if (v === 'Hooked') { const [s, f] = delta(kind, 'Love', w); return [s * 1.5, f * 1.5]; }
  if (v === 'Love') return kind === 'g' ? [1.5 * w, 0] : kind === 'a' ? [2 * w, 0] : [w, 0];
  if (v === 'Keep') return kind === 'g' || kind === 'a' ? [w, 0] : [0.5 * w, 0];
  // "Not this one" used to add 0.3 *success* to the genre ("song bad, genre fine"). A user who never presses
  // "not this genre" then made every rejected genre look loved (web 1.0 trace: 28 rejections → reggae "89% fit").
  // Now each one is a tenth of a genre kill: one miss says little, a dozen sink the genre.
  if (v === 'NotThis') return kind === 'g' ? [0, 0.25 * w] : kind === 'l' ? [0, 0.5 * w] : kind === 'a' ? [0, w] : [0, 0.3 * w];
  if (v === 'KillGenre') return kind === 'l' ? [0, w] : kind === 'g' ? [0, 2.5 * w] : kind === 'a' ? [0, w] : [0, 0];
  return [0, 0];
}

export const HOOK_NAMES = ['repeat', 'energy', 'lift', 'activity', 'bright'];
export const hookDefaults = () => ({ repeat: 0.45, energy: 0.2, lift: 0.15, activity: 0.1, bright: 0.1 });

/** Per-listener hook finder weights, learned from positive votes, plus an old-vs-new scoreboard. */
export class HookTuning {
  static LearningRate = 0.1; static MinWeight = 0.02;
  constructor(o = {}) { this.weights = o.weights ?? hookDefaults(); this.baseline = o.baseline ?? 0.5; this.stats = o.stats ?? {}; }
  static score(st) { return st.samples === 0 ? 0 : st.rewardSum / st.samples; }
  static reward(v, ms, sampleMs, replays) {
    const speed = ms <= 0 || sampleMs <= 0 ? 0.5 : clamp(1 - ms / sampleMs, 0, 1);
    const r = v === 'Hooked' ? 1 : v === 'Love' ? 0.4 + 0.6 * speed : v === 'Keep' ? 0.2 + 0.5 * speed : null;
    return r == null ? null : Math.min(1, r + 0.1 * replays);
  }
  record(play, v, ms, sampleMs) {
    if (!play.picker || v === 'Skip') return;
    const st = this.stats[play.picker] ??= { samples: 0, positives: 0, hooked: 0, replays: 0, rewardSum: 0 };
    st.samples++; st.replays += play.replays ?? 0;
    const r = HookTuning.reward(v, ms, sampleMs, play.replays ?? 0);
    if (r == null) return;
    st.positives++; st.rewardSum += r;
    if (v === 'Hooked') st.hooked++;
    if (play.picker !== 'v2' || !play.features || Object.keys(play.features).length === 0) return;
    const adv = r - this.baseline;
    this.baseline = 0.9 * this.baseline + 0.1 * r;
    for (const k of HOOK_NAMES)
      if (k in play.features) this.weights[k] = Math.max(HookTuning.MinWeight, (this.weights[k] ?? HookTuning.MinWeight) + HookTuning.LearningRate * adv * (play.features[k] - 0.5));
    const sum = Object.values(this.weights).reduce((a, b) => a + b, 0);
    for (const k of Object.keys(this.weights)) this.weights[k] /= sum;
  }
}

/** Learned taste for one profile. Features g:/a:/p:/e:/l:, kept globally ("*") and per mood. */
export class PreferenceModel {
  constructor(o = {}) {
    this.contexts = o.contexts ?? {};                       // ctx -> feature -> [a, b]
    for (const k of ['rejected', 'loved', 'kept', 'seen', 'hookedTracks']) this[k] = new Set(o[k] ?? []);
    this.hook = new HookTuning(o.hook);
    this.genreKills = o.genreKills ?? {};                   // genre -> weight of explicit "not this genre" votes (fades with decay)
    this.artistNames = o.artistNames ?? {};
    this.artistIds = o.artistIds ?? {};
  }
  toJSON() {
    const o = { contexts: this.contexts, genreKills: this.genreKills, hook: this.hook, artistNames: this.artistNames, artistIds: this.artistIds };
    for (const k of ['rejected', 'loved', 'kept', 'seen', 'hookedTracks']) o[k] = [...this[k]];
    return o;
  }
  get(ctx, f, create = false) {
    let d = this.contexts[ctx];
    if (!d) { if (!create) return null; d = this.contexts[ctx] = {}; }
    let st = d[f];
    if (!st) { if (!create) return null; st = d[f] = [1, 1]; }
    return st;
  }
  applyVote(t, vote, ms, sampleMs, mood) {
    const w = reactionWeight(ms, sampleMs), ak = artistKey(t);
    this.seen.add(t.key);
    if (ak) {
      this.artistNames[ak] = t.artist;
      const known = this.artistIds[ak];
      if (known == null || (known.startsWith('am:') && !t.artistId.startsWith('am:'))) this.artistIds[ak] = t.artistId;
    }
    switch (vote) {
      case 'Hooked': this.hookedTracks.add(t.key); this.loved.add(t.key); this.kept.add(t.key); break;
      case 'Love': this.loved.add(t.key); this.kept.add(t.key); break;
      case 'Keep': this.kept.add(t.key); break;
      case 'NotThis': this.rejected.add(t.key); break;
      case 'KillGenre': this.rejected.add(t.key); for (const g of t.genres) this.genreKills[g] = (this.genreKills[g] ?? 0) + w; break;
      case 'Skip': return;
    }
    for (const ctx of mood === Mood.Any ? [GLOBAL] : [GLOBAL, mood])
      for (const f of features(t)) {
        const [s, fl] = delta(f[0], vote, w), st = this.get(ctx, f, true);
        st[0] += s; st[1] += fl;
      }
  }
  applyDuel(winner, loser, mood) {
    const wk = artistKey(winner), lk = artistKey(loser);
    for (const ctx of mood === Mood.Any ? [GLOBAL] : [GLOBAL, mood]) {
      this.get(ctx, `a:${wk}`, true)[0] += 0.5;
      if (lk !== wk) this.get(ctx, `a:${lk}`, true)[1] += 0.25;
    }
  }
  /** Global evidence counts half under a mood; the mood's own evidence counts fully. */
  blended(mood, f) {
    const g = this.get(GLOBAL, f), k = mood === Mood.Any ? 1 : 0.5;
    let a = 1 + ((g?.[0] ?? 1) - 1) * k, b = 1 + ((g?.[1] ?? 1) - 1) * k;
    if (mood !== Mood.Any) { const c = this.get(mood, f); if (c) { a += c[0] - 1; b += c[1] - 1; } }
    return [a, b];
  }
  decay(factor = 0.97) {
    for (const d of Object.values(this.contexts)) for (const st of Object.values(d)) { st[0] = 1 + (st[0] - 1) * factor; st[1] = 1 + (st[1] - 1) * factor; }
    for (const g of Object.keys(this.genreKills)) { this.genreKills[g] *= factor; if (this.genreKills[g] < 0.05) delete this.genreKills[g]; }
  }
  genreMean(g) { const [a, b] = this.blended(Mood.Any, `g:${g}`); return a / (a + b); }
  /** Forget everything learned about a genre (beliefs and explicit kills): "give it another chance". */
  forgiveGenre(g) {
    for (const d of Object.values(this.contexts)) delete d[`g:${g}`];
    delete this.genreKills[g];
  }

  /** Liked artists by key, strongest first: [{artistKey, mean, evidence}]. */
  topArtists(mood, n) {
    const ids = new Set();
    for (const d of Object.values(this.contexts)) for (const k of Object.keys(d)) if (k.startsWith('a:')) ids.add(k);
    return [...ids].map(f => { const [a, b] = this.blended(mood, f); return { artistKey: f.slice(2), mean: a / (a + b), evidence: a + b - 2 }; })
      .filter(x => x.mean > 0.6).sort((x, y) => y.mean * Math.log(2 + y.evidence) - x.mean * Math.log(2 + x.evidence)).slice(0, n);
  }
  /** Genre clearly sunk (cache evicts it): mean < .25 with evidence >= 3. */
  /**
   * Excluded from stocking only by an explicit "not this genre" (≥ 0.75 vote weight, so one decisive ↓), fading as
   * runs pass. Repeated "not this one" never excludes a genre: in blind mode the listener can't see the genre, and
   * people who use this app rarely want a whole genre gone. Those misses only lower its odds (beliefs + taste map).
   */
  sunk(g) { return (this.genreKills[g] ?? 0) >= 0.75; }

  /** Recomputes the beliefs from the stored votes (after a change to the vote deltas). Keeps hook tuning. */
  static rebuild(old, profileId, runs, tracks, sampleMs) {
    const m = new PreferenceModel({ hook: old.hook, artistNames: old.artistNames, artistIds: old.artistIds });
    for (const k of ['seen', 'rejected', 'loved', 'kept', 'hookedTracks']) m[k] = new Set(old[k]);
    for (const r of runs) {
      if (!r.profileIds.includes(profileId)) continue;
      m.decay();
      for (const v of r.votes) { const t = tracks.get(v.trackKey); if (v.profileId === profileId && t) m.applyVote(t, v.vote, v.reactionMs, sampleMs, r.mood); }
    }
    return m;
  }
}

/**
 * Genres any of these listeners has clearly turned down: belief mean < 0.4 with evidence ≥ 1 (about four "not this one"
 * with no like, or one "not this genre"). Softer than a ban: such a genre is never variety filler and gets a smaller
 * share of the stock, but it still plays when nothing else is on hand, and it recovers as old votes fade.
 */
export function dislikedGenres(models) {
  const out = new Set();
  for (const m of models) {
    for (const f of Object.keys(m.contexts[GLOBAL] ?? {})) {
      if (!f.startsWith('g:')) continue;
      const [a, b] = m.blended(Mood.Any, f);
      if (a + b - 2 >= 1 && a / (a + b) < 0.4) out.add(+f.slice(2));
    }
  }
  return out;
}

/** Taste similarity of two listeners in [0,1]: cosine of genre/artist/language leanings over shared features. */
export function similarity(a, b) {
  const lean = m => {
    const d = m.contexts[GLOBAL], r = new Map();
    if (d) for (const [k, [x, y]] of Object.entries(d)) if ('gal'.includes(k[0]) && x + y - 2 >= 1) r.set(k, x / (x + y) - 0.5);
    return r;
  };
  const fa = lean(a), fb = lean(b), shared = [...fa.keys()].filter(k => fb.has(k));
  if (shared.length === 0) return 0;
  let dot = 0, na = 0, nb = 0;
  for (const k of shared) { dot += fa.get(k) * fb.get(k); na += fa.get(k) ** 2; nb += fb.get(k) ** 2; }
  if (na === 0 || nb === 0) return 0;
  return Math.max(0, dot / Math.sqrt(na * nb)) * shared.length / (shared.length + 5);
}

/** Selector.Score with sampled=false: belief means. Used for crowd-slot vetoes and playoff pairs. */
export function beliefScore(t, models, mood, s) {
  if (t.genres.some(g => s.hatedGenres.includes(g)) || !langAllowed(t, s)) return 0;
  const per = models.map(m => scoreOne(t, m, mood, s));
  return per.length === 1 ? per[0] : 0.75 * Math.min(...per) + 0.25 * per.reduce((a, b) => a + b, 0) / per.length;
}
function scoreOne(t, m, mood, s) {
  if (m.rejected.has(t.key)) return 0;
  const lerp = (a, b, x) => a + (b - a) * clamp(x, 0, 1);
  const k = lerp(1, 0.3, s.adventure), unknownMean = lerp(0.38, 0.62, s.adventure);
  const value = f => {
    let [a, b] = m.blended(mood, f);
    if (f.startsWith('g:') && s.lovedGenres.includes(+f.slice(2))) a += 3;
    if (a + b - 2 < 0.01) return unknownMean;
    a = 1 + (a - 1) * k; b = 1 + (b - 1) * k;
    return a / (a + b);
  };
  let sum = 0, wsum = 0;
  const gv = t.genres.length === 0 ? unknownMean : t.genres.reduce((acc, g) => acc + value(`g:${g}`), 0) / t.genres.length;
  sum += 0.35 * gv; wsum += 0.35;
  for (const f of features(t)) {
    if (f[0] === 'g') continue;
    const w = f[0] === 'a' ? 0.35 : f[0] === 'l' ? 0.15 : 0.1;
    sum += w * value(f); wsum += w;
  }
  return 0.75 * (sum / wsum) + 0.25 * (1 - Math.abs(popularity(t) - s.popularity));
}

// ---------- convergence (two listeners) ----------
export const pairKey = (a, b) => a < b ? `${a}|${b}` : `${b}|${a}`;
const positive = v => isPositive(v) ? true : v === 'NotThis' || v === 'KillGenre' ? false : null;
const round3 = x => Math.round(x * 1000) / 1000;

export function converge(votes, a, b, sim, previous) {
  let agree = 0, disagree = 0, both = 0, samples = 0;
  const by = new Map();
  for (const v of votes) { if (!by.has(v.trackKey)) by.set(v.trackKey, []); by.get(v.trackKey).push(v); }
  for (const g of by.values()) {
    const va = g.findLast(v => v.profileId === a), vb = g.findLast(v => v.profileId === b);
    if (!va || !vb) continue;
    samples++;
    const pa = positive(va.vote), pb = positive(vb.vote);
    if (pa == null || pb == null) continue;
    if (pa === pb) agree++; else disagree++;
    if (pa && pb) both++;
  }
  const agreement = agree + disagree === 0 ? 0.5 : agree / (agree + disagree);
  return { samples, agree, disagree, bothLiked: both, agreement: round3(agreement), similarity: round3(sim),
    compatibility: Math.round(100 * (0.6 * agreement + 0.4 * clamp(sim, 0, 1))), previous: previous ?? null, overlap: null, sharedFound: null };
}
export const withOverlap = (v, overlap, shared) => ({ ...v, overlap: round3(overlap), sharedFound: shared,
  compatibility: Math.round(100 * (0.5 * v.agreement + 0.5 * clamp(overlap, 0, 1))) });
