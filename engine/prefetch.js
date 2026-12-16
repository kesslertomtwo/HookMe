// Clip cache and background stocking: port of ClipCache.cs and Prefetcher.cs. Clip bytes live in IndexedDB.
import { Mood, artistKey, langAllowed, sessionSize, dislikedGenres, cleanOk, KIDS_GENRE, steerOf } from './model.js';
import { joint } from './taste.js';
import { TasteService } from './discovery.js';
import { AUDIO_VERSION } from './store.js';

export const MAX_CLIP_BYTES = 3_000_000;

export function extensionFor(type, url) {
  if (type === 'audio/mpeg' || type === 'audio/mp3') return '.mp3';
  if (['audio/mp4', 'audio/x-m4a', 'audio/aac'].includes(type)) return '.m4a';
  if (['audio/wav', 'audio/x-wav', 'audio/wave'].includes(type)) return '.wav';
  return /\.m4a/i.test(url) ? '.m4a' : '.mp3';
}
const mimeFor = ext => ext === '.m4a' ? 'audio/mp4' : ext === '.wav' ? 'audio/wav' : 'audio/mpeg';

/** Drops unwanted clips first, then least-recently-used until under the cap. */
export function chooseEvictions(entries, capBytes, unwanted) {
  const victims = entries.filter(e => unwanted(e.trackKey)).map(e => e.trackKey), v = new Set(victims);
  let total = entries.filter(e => !v.has(e.trackKey)).reduce((s, e) => s + e.bytes, 0);
  for (const e of entries.filter(e => !v.has(e.trackKey)).sort((a, b) => Date.parse(a.lastUsed) - Date.parse(b.lastUsed))) {
    if (total <= capBytes) break;
    victims.push(e.trackKey); total -= e.bytes;
  }
  return victims;
}

export class ClipCache {
  constructor(store, http, catalog, itunes) { this.store = store; this.http = http; this.cat = catalog; this.itunes = itunes; }
  has(key) { return this.store.clips.has(key); }

  /** Clip bytes for playback; marks it used. null if not cached. */
  async get(key) {
    const c = this.store.clips.get(key);
    if (!c) return null;
    c.lastUsed = new Date().toISOString();
    const rec = await this.store.backend.getClip(key);
    if (!rec) { this.store.clips.delete(key); return null; }
    return { bytes: rec.bytes, type: rec.type ?? mimeFor(c.ext) };
  }

  /** Downloads the clip if missing. Deezer preview links expire, so a 403 (or a blocked fetch) triggers one refresh. */
  async ensure(t, country) {
    if (this.has(t.key)) return true;
    let url = t.previewUrl;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (url == null && attempt === 0) {
        try { const fresh = await this.cat.refresh(t); if (fresh) { this.remember(fresh); url = fresh.previewUrl; } } catch { /* fall through */ }
      }
      if (url == null && this.itunes) { try { url = await this.itunes.find(t.artist, t.title, country); } catch { /* none */ } }
      if (url == null) return false;
      let resp;
      try { resp = await this.http.bytes(url); }
      catch { resp = { status: 403, body: null }; }   // cross-origin 403s surface as network errors in a browser
      if ((resp.status === 403 || resp.status === 410) && attempt === 0) {
        try { url = (await this.cat.refresh(t))?.previewUrl ?? null; } catch { url = null; }
        continue;
      }
      if (!resp.body || resp.status >= 400) return false;
      const bytes = resp.body;
      if (bytes.length === 0 || bytes.length > MAX_CLIP_BYTES) return false;
      const ext = extensionFor(resp.type?.split(';')[0], url);
      await this.store.backend.putClip(t.key, bytes, mimeFor(ext));
      const now = new Date().toISOString();
      this.store.clips.set(t.key, { trackKey: t.key, ext, bytes: bytes.length, addedAt: now, lastUsed: now, bestOffsetSec: null });
      return true;
    }
    return false;
  }

  remember(fresh) {
    const old = this.store.tracks.get(fresh.key);
    if (old) for (const g of old.genres) if (!fresh.genres.includes(g)) fresh.genres.push(g);
    if (old?.audio && !fresh.audio) { fresh.audio = old.audio; fresh.audioVersion = old.audioVersion; }
    this.store.tracks.set(fresh.key, fresh);
  }

  remove(key) {
    if (!this.store.clips.delete(key)) return;
    this.store.backend.delClip(key).catch(() => {});
  }

  /** Looks up whether a song is explicit (once) and remembers the answer on the track. */
  async checkExplicit(t, country) {
    if (typeof t.explicit === 'boolean' || t.explicitChecked) return t.explicit;
    const ex = this.cat.explicitOf ? await this.cat.explicitOf(t, country, this.itunes) : null;
    t.explicit = typeof ex === 'boolean' ? ex : null; t.explicitChecked = true;
    const stored = this.store.tracks.get(t.key);
    if (stored && stored !== t) { stored.explicit = t.explicit; stored.explicitChecked = true; }
    return t.explicit;
  }

  setOffset(key, offset) { const c = this.store.clips.get(key); if (c) c.bestOffsetSec = Math.max(0, offset); }

  stats() { let bytes = 0; for (const c of this.store.clips.values()) bytes += c.bytes; return { count: this.store.clips.size, bytes }; }

  evict(capBytes, unwanted, keep) {
    const victims = chooseEvictions([...this.store.clips.values()].filter(c => !keep?.has(c.trackKey)), capBytes, unwanted);
    for (const k of victims) this.remove(k);
    return victims.length;
  }
}

export const OVERSTOCK = 2.5;
/**
 * Most of the ready clips one genre may hold: 35% (one lane) … 15% (all over the map). Variety rules at pick time can
 * only spread out what is stocked; without this, one discovery pass of 5 genre charts filled the cache for good.
 */
export const genreShare = range => 0.35 - 0.2 * Math.min(1, Math.max(0, range));
export const genreQuota = (target, range) => Math.max(4, Math.ceil(target * genreShare(range)));

export function genreCounts(tracks) {
  const c = new Map();
  for (const t of tracks) for (const g of t.genres) c.set(g, (c.get(g) ?? 0) + 1);
  return c;
}
/** Ready clips beyond the genre quota, newest first (the oldest stay: they may already be fingerprinted). */
export function overQuota(ready, quota) {
  const q = typeof quota === 'function' ? quota : () => quota, c = new Map(), out = [];
  for (const t of ready) {
    const over = t.genres.some(g => (c.get(g) ?? 0) >= q(g));
    if (over) out.push(t.key); else for (const g of t.genres) c.set(g, (c.get(g) ?? 0) + 1);
  }
  return out;
}

/** "Clean only" is on and nobody has checked this song yet: keep its clip, don't play it until checked. */
export const cleanPending = (t, s) => s.cleanOnly && t.explicit == null && !t.explicitChecked;

/**
 * Tracks whose clip is worth keeping for the active profile(s): unseen, not rejected, genre not hated or explicitly
 * killed, language allowed, and clean when "Clean lyrics only" is on (opts.pendingOk: also keep unchecked ones).
 */
export function wanted(t, models, s, opts = {}) {
  if (t.source.startsWith('calib:')) return false;
  if (!cleanOk(t, s) && !(opts.pendingOk && cleanPending(t, s))) return false;
  if (t.genres.some(g => s.hatedGenres.includes(g)) || !langAllowed(t, s)) return false;
  for (const m of models) {
    if (m.seen.has(t.key) || m.rejected.has(t.key)) return false;
    if (t.genres.some(g => m.sunk(g))) return false;
  }
  return true;
}

export class Prefetcher {
  constructor(store, discovery, cache, signals) {
    this.store = store; this.discovery = discovery; this.cache = cache; this.signals = signals;
    this.activeProfiles = []; this.status = 'idle'; this.lastError = null;
    this.protected = () => new Set();
    this.passing = null; this.rng = Math.random;
  }

  context() {
    const ids = this.activeProfiles.length ? this.activeProfiles : [this.store.profiles[0].id];
    return { ids, models: ids.map(id => this.store.model(id)), s: this.store.profile(ids[0]).settings };
  }

  target() {
    const p = this.store.profile(this.activeProfiles[0] ?? this.store.profiles[0].id);
    return Math.max(40, Math.ceil(sessionSize(p.settings, p.avgDecisionMs) * OVERSTOCK));
  }

  readyTracks() {
    const { models, s } = this.context(), out = [];
    for (const k of this.store.clips.keys()) { const t = this.store.tracks.get(k); if (t && wanted(t, models, s)) out.push(t); }
    return out;
  }

  /** Cached clips without a current sound fingerprint: the ones about to be sampled first. */
  analysisTodo(n) {
    const needs = t => t.audio == null || t.audioVersion !== AUDIO_VERSION;
    // The fingerprint check's clips go first: they are downloaded only to be fingerprinted, then deleted.
    const first = (this.analysisFirst?.() ?? []).map(k => this.store.tracks.get(k)).filter(t => t && needs(t) && this.store.clips.has(t.key));
    if (first.length) return first.slice(0, n);
    const ready = this.readyTracks().filter(needs);
    if (ready.length >= n) return ready.slice(0, n);
    const r = new Set(ready.map(t => t.key)), others = [];
    for (const k of this.store.clips.keys()) {
      if (others.length >= n - ready.length) break;
      const t = this.store.tracks.get(k);
      if (t && needs(t) && !r.has(k)) others.push(t);
    }
    return [...ready, ...others];
  }

  /** Background loop: a pass now, then every 2 minutes or when kicked. */
  start() {
    if (this._started) return;
    this._started = true;
    const loop = async () => {
      try { await this.runPass(null); this.lastError = null; }
      catch (e) { this.lastError = e.message ?? String(e); this.store.log('log', { level: 'Warning', msg: `Prefetch pass failed: ${this.lastError}` }); }
      this._timer = setTimeout(loop, 120_000);
      this._wake = () => { clearTimeout(this._timer); this._wake = null; loop(); };
    };
    loop();
  }
  kick() { this._wake?.(); }

  /** One stocking pass. minReady lets a session ask for "just enough to start" quickly. Passes never overlap. */
  async runPass(minReady) {
    while (this.passing) await this.passing.catch(() => {});
    this.passing = this.#pass(minReady);
    try { await this.passing; } finally { this.passing = null; }
  }

  /** Most candidates one stocking pass scores with the taste model. */
  static MaxScored = 600;

  /** How many genres the stock should offer that the listener could still like: one lane = 2 … all over the map = 8. */
  static genreGoal = s => Math.round(2 + 6 * s.range);

  /** Genres with at least two ready clips that the listeners haven't turned down. */
  openGenres(models, s, ready = this.readyTracks()) {
    const disliked = dislikedGenres(models), c = genreCounts(ready), open = new Set();
    for (const [g, n] of c) if (n >= 2 && !disliked.has(g) && !s.hatedGenres.includes(g)) open.add(g);
    return open;
  }

  /** Clips a loved genre should always have ready: set a genre to "love" and it plays this run, not "some day". */
  static LovedMin = 6;
  /** Kid mode wants kids' songs for a large share of a run, so it keeps a deeper stock of them. */
  static KidsMin = 24;
  static lovedMin(s, g) { return s.kid && g === KIDS_GENRE ? Prefetcher.KidsMin : Prefetcher.LovedMin; }
  lovedShort(s, ready = this.readyTracks()) {
    const c = genreCounts(ready);
    return s.lovedGenres.filter(g => !s.hatedGenres.includes(g) && (c.get(g) ?? 0) < Prefetcher.lovedMin(s, g));
  }

  /** Quick start: songs from the artists the listener named (and their neighbours) to keep ready. */
  static SeedMin = 12;
  // "Steering" songs: from the artists the listener named (web 2.5) or from the decades they picked (web 2.9).
  static seedSig(s) { return [...(s.seedArtists ?? []).map(a => a.id), ...(s.decades ?? [])].join(','); }
  static seedOf(s) { return steerOf(s); }
  seedShort(s, ready = this.readyTracks()) {
    if (!s.seedArtists?.length && !s.decades?.length) return 0;
    const isSeed = Prefetcher.seedOf(s);
    return Math.max(0, Prefetcher.SeedMin - ready.filter(isSeed).length);
  }

  /**
   * "More like this" (web 3.0): stock a few of the song's artist and neighbours at once, outside the genre quota (the
   * listener asked for exactly this). Returns the keys stocked; the session protects them from eviction.
   */
  static LikeStock = 8;
  async stockLike(t) {
    const { models, s } = this.context(), keys = [];
    const found = (await this.discovery.like(t, s, models)).filter(x => wanted(x, models, s, { pendingOk: true }));
    for (const x of found) {
      if (keys.length >= Prefetcher.LikeStock) break;
      if (this.store.clips.has(x.key)) { if (cleanOk(x, s)) keys.push(x.key); continue; }
      if (cleanPending(x, s)) { try { await this.cache.checkExplicit(x, s.country); } catch { /* unrated */ } if (!cleanOk(x, s)) continue; }
      try { if (await this.cache.ensure(x, s.country)) keys.push(x.key); } catch { /* next */ }
    }
    this.store.saveSoon(500);
    return keys;
  }

  /** Mid-session: if turned-down genres leave too little to rotate through, or a loved genre has run dry, restock in the background. */
  widenIfNarrow() {
    if (this.passing || Date.now() - (this._lastWiden ?? 0) < 20_000) return;
    const { models, s } = this.context();
    if (this.openGenres(models, s).size >= Prefetcher.genreGoal(s) && this.lovedShort(s).length === 0 && (this.seedShort(s) === 0 || this._seeded === Prefetcher.seedSig(s))) return;
    this._lastWiden = Date.now();
    this.runPass(null).catch(e => { this.lastError = e.message ?? String(e); });
  }
  /** Resolves when no pass is running (tests and the simulator). */
  async idle() { while (this.passing) await this.passing.catch(() => {}); }

  /**
   * "Download on Wi-Fi only" (web 2.9). Only Chrome on Android says what kind of connection it has
   * (navigator.connection.type); elsewhere this can't tell and downloads as usual. Data Saver counts as mobile data.
   */
  static onMobileData(nav = globalThis.navigator) {
    const c = nav?.connection;
    return !!c && (c.type === 'cellular' || (c.saveData === true && c.type !== 'wifi' && c.type !== 'ethernet'));
  }

  async #pass(minReady) {
    const { ids, models, s } = this.context();
    // A session that has nothing to play still gets "just enough to start" (minReady), even on mobile data.
    if (s.wifiOnly && minReady == null && Prefetcher.onMobileData()) { this.status = `waiting for Wi-Fi (${this.readyTracks().length} clips ready)`; return; }
    const keep = this.protected();
    this.cache.evict(s.cacheCapMb * 1048576, k => { const t = this.store.tracks.get(k); return !t || !wanted(t, models, s, { pendingOk: true }); }, keep);
    // "Clean lyrics only": rate cached clips nobody has checked yet (they wait, unplayed, until rated). Up to 60 a pass.
    if (s.cleanOnly) {
      const pending = [...this.store.clips.keys()].map(k => this.store.tracks.get(k)).filter(t => t && cleanPending(t, s) && wanted(t, models, s, { pendingOk: true })).slice(0, 60);
      if (pending.length) this.status = `checking ${pending.length} songs for explicit lyrics`;
      let next = 0;
      const rate = async () => { while (next < pending.length) { const t = pending[next++]; try { await this.cache.checkExplicit(t, s.country); } catch { /* stays unrated */ } } };
      await Promise.all([rate(), rate(), rate()]);
      for (const t of pending) if (t.explicitChecked && t.explicit !== false && !keep.has(t.key)) this.cache.remove(t.key);
    }
    // Genre quota; a genre the listener keeps turning down gets a quarter of it (web 1.3: it held ~70 % of the stock).
    const disliked = dislikedGenres(models), base = genreQuota(this.target(), s.range);
    const quotaOf = g => disliked.has(g) ? Math.max(2, Math.ceil(base / 4)) : base;
    const full = (t, counts) => t.genres.some(g => (counts.get(g) ?? 0) >= quotaOf(g));
    for (const k of overQuota(this.readyTracks(), quotaOf)) if (!keep.has(k)) this.cache.remove(k);
    const target = minReady ?? this.target();
    const readyNow = this.readyTracks(), ready = readyNow.length;
    const present = new Set(genreCounts(readyNow).keys()), open = this.openGenres(models, s, readyNow);
    const missing = minReady == null ? Math.max(0, Prefetcher.genreGoal(s) - open.size) : 0;
    // Loved genres short of clips (web 2.1: loving Kids did nothing while the stock was full of other genres).
    const lovedShort = new Set(this.lovedShort(s, readyNow)), lovedNeed = [...lovedShort].reduce((a, g) => a + Prefetcher.lovedMin(s, g) - (genreCounts(readyNow).get(g) ?? 0), 0);
    // Artists the listener named (web 2.5). Fetched once per set of names per page load: if they have few clean songs,
    // the stock doesn't keep asking.
    const seedSig = Prefetcher.seedSig(s), seedTrack = Prefetcher.seedOf(s);
    let seedNeed = this.seedShort(s, readyNow);
    if (seedNeed > 0 && this._seeded === seedSig)   // already fetched: only what's left of those songs can still help
      seedNeed = Math.min(seedNeed, [...this.store.tracks.values()].filter(t => seedTrack(t) && !this.store.clips.has(t.key) && wanted(t, models, s, { pendingOk: true })).length);
    if (ready >= target && missing === 0 && lovedNeed === 0 && seedNeed === 0) { this.status = `ready (${ready} clips)`; return; }
    const need = Math.max(target - ready, 4 * missing, lovedNeed, seedNeed);
    const lovedTrack = t => t.genres.some(g => lovedShort.has(g));
    const fresh = t => t.genres.length > 0 && t.genres.every(g => !present.has(g) && !disliked.has(g));
    const uncached = () => [...this.store.tracks.values()].filter(t => !this.store.clips.has(t.key) && wanted(t, models, s, { pendingOk: true }));
    const stockable = list => {   // how many of these fit under the quota
      const counts = genreCounts(this.readyTracks());
      let n = 0;
      for (const t of list) {
        if (full(t, counts)) continue;
        for (const g of t.genres) counts.set(g, (counts.get(g) ?? 0) + 1);
        n++;
      }
      return n;
    };
    const newGenres = list => new Set(list.filter(fresh).flatMap(t => t.genres)).size;
    let pool = uncached();
    // A loved genre with too few songs known: fetch exactly its chart first.
    if (lovedShort.size && pool.filter(lovedTrack).length < lovedNeed * 2) {
      this.status = 'finding the genres you love';
      await this.discovery.expand(models, s, { only: [...lovedShort], chartsOnly: true });
      pool = uncached();
    }
    if (seedNeed > 0 && this._seeded !== seedSig) {
      this.status = 'finding the artists you named';
      this._seeded = seedSig;
      await this.discovery.seed(s, models);
      pool = uncached();
    }
    for (let i = 0; i < 3 && (stockable(pool) < need * 2 || newGenres(pool) < missing); i++) {
      this.status = 'discovering music';
      // Short of genres: draw only genres not stocked yet and not turned down, charts only (fast).
      // Turned-down genres are never drawn again (they return as old votes fade); their Adventure bonus used to
      // make them about as likely as a genre never heard.
      const added = await this.discovery.expand(models, s, newGenres(pool) < missing ? { exclude: new Set([...present, ...disliked]), chartsOnly: true } : { exclude: disliked });
      if (added === 0 && i > 0) break;
      pool = uncached();
    }
    this.status = `caching ${need} clips`;
    // Stock what the taste map finds promising *or* uncertain (upper confidence bound): good samples and good probes.
    // When short of genres, songs from new genres go first.
    const taste = new TasteService(this.store), gps = ids.map(p => taste.build(p, Mood.Any)), perArtist = new Map();
    // Score at most MaxScored candidates (songs from new genres first, the rest a random sample), yielding to the page
    // every 40, so a big catalog never freezes the screen (8,000 candidates took ~0.8 s here, ~4 s on a phone).
    const eligible = pool.filter(t => !t.genres.some(g => s.hatedGenres.includes(g)));
    // Steering songs (named artists, picked decades) get a head start only up to what's missing: a decade playlist
    // brings ~100 songs, and stocking them all first made a run 96 % that decade (web 2.9).
    const steer = seedNeed > 0 ? eligible.filter(t => seedTrack(t) && !lovedTrack(t)) : [];
    for (let i = steer.length - 1; i > 0; i--) { const j = Math.floor(this.rng() * (i + 1)); [steer[i], steer[j]] = [steer[j], steer[i]]; }
    const first = [...eligible.filter(t => lovedTrack(t) || (missing > 0 && fresh(t))), ...steer.slice(0, seedNeed * 2)], firstSet = new Set(first);
    const rest = eligible.filter(t => !firstSet.has(t));
    for (let i = rest.length - 1; i > 0; i--) { const j = Math.floor(this.rng() * (i + 1)); [rest[i], rest[j]] = [rest[j], rest[i]]; }
    const candidates = [...first, ...rest].slice(0, Math.max(Prefetcher.MaxScored, first.length));
    const scored = [];
    for (let i = 0; i < candidates.length; i++) {
      const t = candidates[i], j = joint(gps.map(g => g.predict(taste.itemOf(t))));
      scored.push({ t, v: j.mu + 0.8 * j.sd + 0.05 * this.rng() + (firstSet.has(t) ? 10 : 0) });
      if (i % 40 === 39) await new Promise(r => setTimeout(r, 0));
    }
    const picks = scored
      .sort((a, b) => b.v - a.v)
      .filter(x => { const k = artistKey(x.t), n = (perArtist.get(k) ?? 0) + 1; perArtist.set(k, n); return n <= 2; })
      .map(x => x.t);
    let got = 0, next = 0;
    const stocked = genreCounts(this.readyTracks());
    const worker = async () => {
      while (next < picks.length && got < need) {
        const t = picks[next++];
        if (full(t, stocked)) continue;
        if (cleanPending(t, s)) { try { await this.cache.checkExplicit(t, s.country); } catch { /* unrated */ } if (!cleanOk(t, s)) continue; }
        for (const g of t.genres) stocked.set(g, (stocked.get(g) ?? 0) + 1);   // reserve before the download
        try { if (await this.cache.ensure(t, s.country)) got++; else for (const g of t.genres) stocked.set(g, stocked.get(g) - 1); }
        catch { for (const g of t.genres) stocked.set(g, stocked.get(g) - 1); }
        this.status = `caching clips (${this.readyTracks().length} ready)`;
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
    await this.enrichContext(models);
    this.pruneCatalog(models);
    this.store.saveSoon(200);
    this.status = `ready (${this.readyTracks().length} clips)`;
  }

  async enrichContext(models) {
    if (!this.signals?.enabled) return;
    this.status = 'learning which artists go together';
    const fav = models.flatMap(m => m.topArtists(Mood.Any, 8).map(a => ({ key: a.artistKey, id: m.artistIds[a.artistKey] ?? 'am:' + a.artistKey, name: m.artistNames[a.artistKey] ?? a.artistKey })));
    const upcoming = this.readyTracks().map(t => ({ key: artistKey(t), id: t.artistId, name: t.artist }));
    try { await this.signals.enrich([...fav, ...upcoming], 25); } catch (e) { this.lastError = e.message; }
  }

  /** Keeps the track list bounded: drop uncached, unseen tracks past 20k. */
  pruneCatalog(models) {
    const st = this.store;
    if (st.tracks.size <= 20_000) return;
    const keep = new Set(st.runs.flatMap(r => r.playlist.map(p => p.track.key)));
    for (const k of [...st.tracks.keys()])
      if (st.tracks.size > 15_000 && !st.clips.has(k) && !keep.has(k) && !models.some(m => m.seen.has(k))) st.tracks.delete(k);
  }
}
