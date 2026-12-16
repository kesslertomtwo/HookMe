// Candidate pool growth and crowd signals: port of Discovery.cs, Signals.cs (Deezer playlists; Last.fm is stage 4)
// and TasteService from Taste.cs.
import { Mood, artistKey, norm, popularity, language, songId } from './model.js';
import { TasteGP, priorFor } from './taste.js';
import { AUDIO_VERSION } from './store.js';

// ---------- taste service: Items and per-listener GP models ----------
export const MAX_OBSERVATIONS = 320;

export class TasteService {
  constructor(store) { this.store = store; }

  itemOf = t => {
    const st = this.store;
    let audio = t.audioVersion === AUDIO_VERSION ? st.audioStats.standardize(t.audio) : null;
    const w = st.audioWeights;
    if (audio && w && w.length === audio.length) audio = audio.map((z, i) => z * w[i]);
    return { key: t.key, audio, genres: t.genres, artistKey: artistKey(t), pop: popularity(t), year: t.year ?? null,
      lang: language(t), ctx: normalizedCtx(st.artistContext[artistKey(t)]), seed: t.source?.startsWith('seed:') ? t.source.slice(5) : null };
  };

  observations(profileId, current = []) {
    const st = this.store, sampleMs = st.profile(profileId).settings.sampleSeconds * 1000;
    const runs = [...(st.guestRuns?.get(profileId) ?? []), ...st.runs.filter(r => r.profileIds.includes(profileId))];
    const last = new Map();
    runs.forEach((r, i) => { for (const v of r.votes) if (v.profileId === profileId) last.set(v.trackKey, { v, mood: r.mood, ago: runs.length - i }); });
    for (const { v, mood } of current) if (v.profileId === profileId) last.set(v.trackKey, { v, mood, ago: 0 });
    return [...last.values()].filter(x => st.tracks.has(x.v.trackKey))
      .sort((a, b) => a.ago - b.ago).slice(0, MAX_OBSERVATIONS)
      .map(x => ({ x: this.itemOf(st.tracks.get(x.v.trackKey)), y: TasteGP.reward(x.v.vote),
        noise: TasteGP.noise(x.v.vote, x.v.reactionMs, sampleMs, x.ago), mood: x.mood }));
  }

  /** Votes between full kernel-mix selections within a session; in between, the chosen mix is refit once (6× cheaper). */
  static RefitEvery = 8;

  /** cache (optional, per session): Map profileId → { params, votes } remembers the chosen kernel mix. */
  build(profileId, mood, current = [], cache = null) {
    const obs = this.observations(profileId, current), prior = priorFor(this.store.profile(profileId).settings);
    const hit = cache?.get(profileId);
    if (hit && current.length - hit.votes < TasteService.RefitEvery) return new TasteGP(obs, prior, mood, hit.params);
    const gp = TasteGP.fitted(obs, prior, mood);
    cache?.set(profileId, { params: gp.p, votes: current.length });
    return gp;
  }
}

/** Unit-length crowd vector for the kernel (cosine = dot product). */
export function normalizedCtx(c) {
  if (!c || !c.f) return null;
  const vals = Object.values(c.f);
  if (vals.length === 0) return null;
  const n = Math.sqrt(vals.reduce((s, v) => s + v * v, 0));
  if (n === 0) return null;
  const r = {};
  for (const [k, v] of Object.entries(c.f)) r[k] = v / n;
  return r;
}

// ---------- crowd signals ----------
const STOP = new Set(['the', 'a', 'an', 'and', 'of', 'to', 'in', 'for', 'my', 'best', 'top', 'hits', 'music', 'playlist', 'songs', 'mix', 'de', 'la', 'el', 'los', 'las', 'y', '-', '&', '2023', '2024', '2025', '2026']);
export const titleWords = title => [...new Set(title.toLowerCase().split(/[ ,.!|/()[\]:#"']+/)
  .filter(w => w.length >= 3 && !STOP.has(w) && !/^\d+$/.test(w)))];

export class ContextSignals {
  constructor(store, catalog) { this.store = store; this.cat = catalog; this.lastError = null; }
  get enabled() { return !!this.cat?.artistPlaylists; }

  /** Fetches crowd context for artists without it (or whose copy is over 30 days old). artists: [{key, id, name}] */
  async enrich(artists, max) {
    if (!this.enabled) return 0;
    let done = 0;
    const seen = new Set();
    for (const a of artists) {
      if (done >= max) break;
      if (seen.has(a.key)) continue;
      seen.add(a.key);
      const have = this.store.artistContext[a.key];
      if (have && Date.now() - Date.parse(have.fetched) < 30 * 86400e3) continue;
      const ctx = { f: {}, fetched: new Date().toISOString(), sources: 'playlists' };
      try {
        for (const p of await this.cat.artistPlaylists(a.id, a.name, 25)) {
          ctx.f['pl:' + p.id] = 1;
          for (const w of titleWords(p.title)) ctx.f['w:' + w] = Math.min(1, (ctx.f['w:' + w] ?? 0) + 0.3);
        }
      } catch (e) { this.lastError = e.message; continue; }
      this.store.artistContext[a.key] = ctx;
      done++;
    }
    return done;
  }

  /** "Often playlisted with X": tracks from public playlists that feature a liked artist. */
  async playlistNeighbors(key, name, genres, playlists) {
    if (!this.enabled) return [];
    const ids = Object.keys(this.store.artistContext[key]?.f ?? {}).filter(k => k.startsWith('pl:')).map(k => k.slice(3)).slice(0, playlists);
    const result = [];
    for (const id of ids) {
      try { for (const t of await this.cat.playlistTracks(id, 40, genres, name)) result.push({ ...t, source: 'playlist:' + id }); }
      catch { /* one playlist failing shouldn't stop the rest */ }
    }
    return result;
  }
}

// ---------- discovery ----------
/** Familiar: liked genres get almost all the weight. Adventurous: every non-hated genre is equally likely. */
export function genreWeight(g, models, s) {
  if (s.hatedGenres.includes(g)) return 0;
  let familiar = Math.min(...models.map(m => {
    const [a, b] = m.blended(Mood.Any, `g:${g}`), mean = a / (a + b), ev = a + b - 2;
    return ev < 0.5 ? 0.15 : mean * mean;
  }));
  if (s.lovedGenres.includes(g)) familiar = Math.max(familiar, 1);
  return familiar + (1 - familiar) * s.adventure;
}

/**
 * Range sets how many genres a pass draws from: one lane = 2, all over the map = 8. Loved genres (an explicit choice)
 * always get a place, up to k − 2 of them so at least two slots stay open for discovery; the rest are drawn by weight.
 * (Before: a loved genre could miss the draw, and then the whole run, about 1 first run in 3 on the demo catalog.)
 */
export function pickGenres(genres, models, s, rng = Math.random, exclude = null) {
  const k = Math.round(2 + 6 * s.range);
  const weighted = genres.filter(g => !exclude?.has(g.id)).map(g => ({ id: g.id, w: genreWeight(g.id, models, s) })).filter(x => x.w > 0);
  const picked = [];
  const loved = weighted.filter(x => s.lovedGenres.includes(x.id));
  for (let i = loved.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [loved[i], loved[j]] = [loved[j], loved[i]]; }
  for (const x of loved.slice(0, Math.max(1, k - 2))) { picked.push(x.id); weighted.splice(weighted.indexOf(x), 1); }
  while (picked.length < k && weighted.length > 0) {
    let r = rng() * weighted.reduce((a, x) => a + x.w, 0), i = 0;
    for (; i < weighted.length - 1; i++) { r -= weighted[i].w; if (r <= 0) break; }
    picked.push(weighted[i].id);
    weighted.splice(i, 1);
  }
  return picked;
}

/** Closest to the Indie↔Superstar slider first. Fans are log-scaled to [0,1] like track rank. */
export const byPopularityFit = (artists, s) => [...artists].sort((a, b) =>
  Math.abs(Math.min(1, Math.max(0, Math.log10(a.fans + 1) / 7)) - s.popularity) - Math.abs(Math.min(1, Math.max(0, Math.log10(b.fans + 1) / 7)) - s.popularity));

export class Discovery {
  constructor(catalog, store, signals, rng = Math.random) { this.cat = catalog; this.store = store; this.signals = signals; this.rng = rng; }

  /** Stored list at once (refreshed once per page load in the background); the network only on the very first run. */
  async genres() {
    const refresh = () => this._refresh ??= this.cat.genres().then(g => { if (g.length) this.store.genres = g; }).catch(() => { this._refresh = null; });
    if (this.store.genres.length > 0) { refresh(); return this.store.genres; }
    await refresh();
    return this.store.genres;
  }

  seedGenres(key) {
    const g = new Set();
    for (const t of this.store.tracks.values()) if (artistKey(t) === key) for (const x of t.genres) g.add(x);
    return [...g];
  }

  /**
   * Adds new, unseen tracks to the store. Returns how many were added.
   * opts.exclude: genre ids not to draw (already stocked, or turned down); opts.chartsOnly: skip the artist expansion;
   * opts.only: fetch exactly these genres' charts (no draw).
   */
  async expand(models, s, opts = {}) {
    const found = [];
    for (const gid of opts.only ?? pickGenres(await this.genres(), models, s, this.rng, opts.exclude ?? null)) {
      try { found.push(...await this.cat.genreChart(gid, 100, s.country)); } catch { /* one bad genre shouldn't stop the pass */ }
    }
    if (opts.chartsOnly) return this.merge(found, models);
    // Follow liked artists into their neighbours. Familiar follows more seeds; indie goes one hop further out.
    const seeds = Math.round(6 - 4 * s.adventure);
    const top = [], seenKeys = new Set();
    for (const m of models) for (const a of m.topArtists(Mood.Any, seeds)) if (!seenKeys.has(a.artistKey)) { seenKeys.add(a.artistKey); top.push(a); }
    top.splice(seeds);
    const nameOf = k => models.map(m => m.artistNames[k]).find(n => n != null) ?? k;
    const idOf = k => models.map(m => m.artistIds[k]).find(n => n != null) ?? 'am:' + k;
    for (const { artistKey: key } of top) {
      try {
        const seedName = nameOf(key), seedGenres = this.seedGenres(key);
        const related = byPopularityFit(await this.cat.relatedArtists(idOf(key), seedName), s).slice(0, 4);
        if (s.popularity < 0.35 && related.length > 0) {
          const last = related.at(-1);
          related.push(...byPopularityFit(await this.cat.relatedArtists(last.id, last.name), s).slice(0, 2));
        }
        for (const rel of related) found.push(...await this.cat.artistTop(rel.id, rel.name, 3, seedGenres, seedName));
      } catch { /* keep going */ }
    }
    if (this.signals?.enabled)
      for (const { artistKey: key } of top.slice(0, 2))
        found.push(...await this.signals.playlistNeighbors(key, nameOf(key), this.seedGenres(key), 2));
    if (models.length === 2) {
      try { found.push(...await this.bridge(models[0], models[1])); } catch { /* optional */ }
    }
    return this.merge(found, models);
  }

  /**
   * Quick start (web 2.5): songs by the artists the listener named, and by their closest neighbours. Tagged
   * source "seed:<artist id>" so the prior can lift them and the stock can keep some ready. Returns how many were added.
   */
  async seed(s, models = []) {
    const found = [];
    for (const a of s.seedArtists ?? []) {
      try {
        const genres = await this.cat.artistGenres(a.id, a.name);
        const tag = t => ({ ...t, genres: t.genres.length ? t.genres : [...genres], source: `seed:${a.id}`, seedArtist: a.name });
        found.push(...(await this.cat.artistTop(a.id, a.name, 6, genres, a.name)).map(tag));
        for (const rel of byPopularityFit(await this.cat.relatedArtists(a.id, a.name), s).slice(0, 5))
          found.push(...(await this.cat.artistTop(rel.id, rel.name, 3, genres, a.name)).map(tag));
      } catch { /* one artist failing shouldn't stop the rest */ }
    }
    // Decades: charts are mostly new songs, so older decades come from "<decade> hits" playlists. A song with no
    // release year takes the decade's first year (only the decade feeds the model).
    for (const d of s.decades ?? []) {
      try {
        const label = d >= 2000 ? `${d}s` : `${String(d).slice(2)}s`;
        for (const pl of (await this.cat.searchPlaylists(`${label} hits`, 3)).slice(0, 2))
          for (const t of await this.cat.playlistTracks(pl.id, 50, [], null))
            found.push({ ...t, year: t.year ?? d, source: t.source || `decade:${d}` });
      } catch { /* keep going */ }
    }
    return this.merge(found, models);
  }

  /**
   * "More like this" (web 3.0): the song's artist and their closest neighbours, as stored tracks (new ones merged in),
   * interleaved so the first few aren't all one artist.
   */
  async like(t, s, models = []) {
    const lists = [];
    const tag = x => ({ ...x, genres: x.genres.length ? x.genres : [...t.genres] });
    try { lists.push((await this.cat.artistTop(t.artistId, t.artist, 4, t.genres, t.artist)).map(tag)); } catch { /* keep going */ }
    try {
      for (const rel of byPopularityFit(await this.cat.relatedArtists(t.artistId, t.artist), s).slice(0, 4))
        lists.push((await this.cat.artistTop(rel.id, rel.name, 2, t.genres, t.artist)).map(tag));
    } catch { /* neighbours are optional */ }
    const found = [];
    for (let i = 0; lists.some(l => i < l.length); i++) for (const l of lists) if (i < l.length) found.push(l[i]);
    this.merge(found, models);
    const byId = new Map([...this.store.tracks.values()].map(x => [songId(x), x]));
    const out = [], seen = new Set();
    for (const x of found) {
      const got = this.store.tracks.get(x.key) ?? byId.get(songId(x));
      if (got && got.key !== t.key && !seen.has(got.key)) { seen.add(got.key); out.push(got); }
    }
    return out;
  }

  /** Bridge artists for two listeners: related to both people's favourites, or one's favourite related to the other's. */
  async bridge(a, b) {
    const around = async m => {
      const related = new Map(), tops = m.topArtists(Mood.Any, 3).map(x => x.artistKey);
      for (const key of tops)
        for (const r of await this.cat.relatedArtists(m.artistIds[key] ?? 'am:' + key, m.artistNames[key] ?? key))
          if (!related.has(norm(r.name))) related.set(norm(r.name), r);
      return { related, tops };
    };
    const A = await around(a), B = await around(b);
    const all = [...[...A.related.keys()].filter(k => B.related.has(k)).map(k => A.related.get(k)),
      ...A.tops.filter(k => B.related.has(k)).map(k => B.related.get(k)),
      ...B.tops.filter(k => A.related.has(k)).map(k => A.related.get(k))];
    const bridges = [], seen = new Set();
    for (const x of all) { const k = norm(x.name); if (!seen.has(k)) { seen.add(k); bridges.push(x); } if (bridges.length >= 5) break; }
    const result = [];
    for (const br of bridges)
      for (const t of await this.cat.artistTop(br.id, br.name, 3, this.seedGenres(norm(br.name)), null))
        result.push({ ...t, source: 'bridge:' + br.id });
    return result;
  }

  merge(found, models) {
    let added = 0;
    // Song identity → key, so an Apple copy of a Deezer song (or one already judged) isn't added again.
    const known = new Map();
    for (const t of this.store.tracks.values()) known.set(songId(t), t.key);
    for (const t of found) {
      if (models.some(m => m.seen.has(t.key))) continue;
      const existing = this.store.tracks.get(t.key) ?? this.store.tracks.get(known.get(songId(t)));
      if (existing) {   // same song from another chart
        for (const g of t.genres) if (!existing.genres.includes(g)) existing.genres.push(g);
        if (t.source?.startsWith('seed:') && !existing.source?.startsWith('seed:')) existing.source = t.source;
      }
      else { this.store.tracks.set(t.key, t); known.set(songId(t), t.key); added++; }
    }
    return added;
  }
}
