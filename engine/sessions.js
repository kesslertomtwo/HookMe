// Sessions: port of Sessions.cs for solo and same-device duo. Two-phone converge moves to the relay (stage 3).
import { VERSION, sessionSize, similarity, beliefScore, converge, withOverlap, pairKey, isPositive, language, dislikedGenres, features, artistKey, HookTuning, Mood, GLOBAL, songId, steerOf, SteerShare } from './model.js';
import { pick, overlap, GenreWindow, championOf } from './taste.js';
import { TasteService } from './discovery.js';
import { PlaylistBuilder } from './playlist.js';
import { AUDIO_VERSION } from './store.js';
import { wireTrack } from './group.js';

const uid = n => Array.from(crypto.getRandomValues(new Uint8Array(n)), b => (b % 36).toString(36)).join('');
const err = (msg, status = 400) => Object.assign(new Error(msg), { status });

export class SessionService {
  constructor(store, prefetcher, cache, discovery, builder) {
    this.store = store; this.prefetcher = prefetcher; this.cache = cache; this.discovery = discovery; this.builder = builder;
    this.sessions = new Map();
    this.taste = new TasteService(store);
    this.rng = Math.random;
    prefetcher.protected = () => {
      const keep = new Set(this.crowdKeep());
      for (const s of this.sessions.values()) { for (const k of s.served) keep.add(k); for (const k of s.likeKeys ?? []) keep.add(k); }
      return keep;
    };
  }

  /** Clips someone got hooked on that another listener hasn't heard yet: worth keeping for them. */
  crowdKeep() {
    const st = this.store, profiles = st.profiles.map(p => p.id);
    return Object.entries(st.hookMarks)
      .filter(([k]) => profiles.some(p => !st.model(p).seen.has(k)))
      .map(([k, marks]) => ({ k, at: Math.max(...marks.map(m => Date.parse(m.at))) }))
      .sort((a, b) => b.at - a.at).slice(0, 200).map(x => x.k);
  }

  /** Tracks other, similar listeners got hooked on → a priority and the spot they were hooked at. */
  crowd(listeners) {
    const st = this.store, result = new Map(), sims = new Map();
    const sim = other => {
      if (!sims.has(other)) sims.set(other, listeners.reduce((a, l) => a + similarity(st.model(l), st.model(other)), 0) / listeners.length);
      return sims.get(other);
    };
    for (const [key, marks] of Object.entries(st.hookMarks)) {
      const others = marks.filter(m => !listeners.includes(m.profileId));
      if (others.length === 0) continue;
      let best = others[0];
      for (const m of others) if (sim(m.profileId) > sim(best.profileId)) best = m;
      const weight = others.reduce((a, m) => a + sim(m.profileId), 0);
      if (weight <= 0.05) continue;
      result.set(key, { boost: Math.min(0.2, 0.12 * weight), offset: best.offsetSec });
    }
    return result;
  }

  get(id) { const s = this.sessions.get(id); if (!s) throw err('Session not found', 404); return s; }
  models(s) { return s.profileIds.map(id => this.store.model(id)); }
  settings(s) { const b = this.store.profile(s.profileIds[0]).settings; return s.clean && !b.cleanOnly ? { ...b, cleanOnly: true } : b; }

  /** warm: what peek() returned for the same settings, preloaded by the page; the first next() serves it if still valid. */
  /** opts (rooms, web 3.2): { group: true } allows up to 5 listeners (guests included); clean forces clean lyrics. */
  start(profileIds, mood, warm = null, opts = {}) {
    if (!Array.isArray(profileIds) || profileIds.length < 1 || profileIds.length > (opts.group ? 5 : 2)) throw err(opts.group ? 'One to five people' : 'One or two profiles');
    if (new Set(profileIds).size !== profileIds.length) throw err('Pick two different people');
    const primary = this.store.profile(profileIds[0]);
    for (const id of profileIds) { const p = this.store.profile(id); this.store.model(id).decay(); p.runs++; }
    this.prefetcher.activeProfiles = [...profileIds];
    const run = { id: uid(12), profileIds: [...profileIds], mood, startedAt: new Date().toISOString(), finishedAt: null,
      votes: [], playlist: [], youTubePlaylistUrl: null, feedback: null };
    const s = { run, profileIds: [...profileIds], mood, planned: sessionSize(primary.settings, primary.avgDecisionMs), served: [], lost: new Set(), pairs: [], lastPhase: null,
      group: !!opts.group, clean: !!opts.clean };
    if (s.group) run.names = profileIds.map(id => this.store.profile(id).name);
    this.sessions.set(run.id, s);
    // Preloaded by the page (peek with the same settings): serve them first, if they are still ready and unjudged.
    const ready = new Map(this.prefetcher.readyTracks().map(t => [t.key, t]));
    s.warm = (warm ?? []).filter(w => ready.has(w.key)).slice(0, 4).map(w => w.key);
    s.served.push(...s.warm);
    this.store.log('session_start', { run: run.id, app: VERSION, mood, planned: s.planned, settings: primary.settings, ready: this.prefetcher.readyTracks().length,
      profiles: profileIds.map(id => ({ id, name: this.store.profile(id).name, runs: this.store.profile(id).runs, votes: this.store.model(id).seen.size })) });
    const names = new Map(this.store.genres.map(g => [g.id, g.name]));
    (warm ?? []).filter(w => s.warm.includes(w.key)).forEach((w, i) => {
      const t = ready.get(w.key), tr = w.trace ?? {};
      this.store.log('pick', { run: run.id, i, key: t.key, title: t.title, artist: t.artist, genres: t.genres.map(g => names.get(g) ?? String(g)),
        src: t.source, seed: t.seedArtist, lang: language(t), year: t.year, rank: t.rank, fp: t.audio != null && t.audioVersion === AUDIO_VERSION,
        mode: `${tr.mode ?? '?'}*`, mu: tr.mu, sd: tr.sd, p: tr.p, score: tr.score, capped: tr.capped || undefined, rep: tr.rep || undefined, disliked: tr.disliked, pool: ready.size });
    });
    return s;
  }

  /** Each listener's taste model, including this session's votes so far. */
  tasteModels(s) {
    const current = s.run.votes.map(v => ({ v, mood: s.mood }));
    s.gpCache ??= new Map();
    return s.profileIds.map(p => this.taste.build(p, s.mood, current, s.gpCache));
  }

  match(s) {
    if (s.profileIds.length !== 2) return null;
    if (s.matchCache?.votes === s.run.votes.length) return s.matchCache.view;
    const [a, b] = s.profileIds, st = this.store;
    const prev = (st.pairs[pairKey(a, b)] ?? []).findLast(p => p.runId !== s.run.id)?.compatibility;
    let view = converge(s.run.votes, a, b, similarity(st.model(a), st.model(b)), prev);
    const gps = this.tasteModels(s);
    const reference = [...st.tracks.values()].filter(t => t.audio != null || st.clips.has(t.key)).slice(0, 400).map(this.taste.itemOf);
    if (reference.length > 0 && gps.every(g => g.count >= 6)) { const o = overlap(gps[0], gps[1], reference); view = withOverlap(view, o.overlap, o.shared); }
    s.matchCache = { votes: s.run.votes.length, view };
    return view;
  }

  /** Adaptive: each batch is chosen with everything learned from the votes so far. */
  async next(id, count, names) {
    const s = this.get(id);
    count = Math.min(count, s.planned - s.served.length);
    if (count <= 0) return [];
    const models = this.models(s), settings = this.settings(s);
    const poolNow = () => this.prefetcher.readyTracks().filter(t => !s.served.includes(t.key) && !s.lost.has(t.key) && (!s.clean || t.explicit === false));
    let pool = poolNow();
    if (pool.length < count) {
      // First run (or cache drained): fetch just enough to start, then let the background fill the rest.
      await this.prefetcher.runPass(s.served.length + count + 6);
      pool = poolNow();
    }
    const { picks, traces, crowd } = this.#choose(s, count, pool);
    this.prefetcher.widenIfNarrow();   // turned-down genres leave too little to rotate through: fetch new ones in the background
    const first = s.served.length;
    s.served.push(...picks.map(p => p.key));
    picks.forEach((t, i) => {
      const tr = traces.find(x => x.key === t.key) ?? {};
      this.store.log('pick', { run: s.run.id, i: first + i, key: t.key, title: t.title, artist: t.artist, genres: t.genres.map(g => names.get(g) ?? String(g)),
        src: t.source, seed: t.seedArtist, lang: language(t), year: t.year, rank: t.rank, fp: t.audio != null && t.audioVersion === AUDIO_VERSION,
        mode: tr.mode, mu: tr.mu, sd: tr.sd, p: tr.p, score: tr.score, capped: tr.capped || undefined, rep: tr.rep || undefined, disliked: tr.disliked, pool: pool.length });
    });
    return picks.map(t => ({ ...this.toDto(t, names, crowd.get(t.key)?.offset ?? null), ...(s.group ? { track: wireTrack(t) } : {}) }));
  }

  /**
   * What a new session with these settings would play first, without starting it (no decay, nothing served). The page
   * calls this on open and when settings change, decodes the clips, and passes them back to start() as `warm`.
   */
  peek(profileIds, mood, count, names) {
    if (!Array.isArray(profileIds) || profileIds.length < 1 || profileIds.length > 2) return [];
    const primary = this.store.profile(profileIds[0]);
    const s = { profileIds, mood, planned: sessionSize(primary.settings, primary.avgDecisionMs), served: [], lost: new Set(), run: { votes: [] } };
    const pool = this.prefetcher.readyTracks();
    if (pool.length < count) return [];
    const { picks, traces, crowd } = this.#choose(s, count, pool);
    return picks.map(t => ({ ...this.toDto(t, names, crowd.get(t.key)?.offset ?? null), trace: traces.find(x => x.key === t.key) ?? null }));
  }

  #choose(s, count, pool) {
    const models = this.models(s), settings = this.settings(s);
    const crowd = this.crowd(s.profileIds);
    // Reserved slots: up to 1 in 5 samples go to songs similar listeners got hooked on, if they pass this listener's vetoes.
    const picks = [], traces = [];
    const quota = Math.max(1, Math.trunc(s.planned / 5)) - s.served.filter(k => crowd.has(k)).length;
    for (const t of pool.filter(t => crowd.has(t.key)).sort((a, b) => crowd.get(b.key).boost - crowd.get(a.key).boost)) {
      if (picks.length >= Math.min(quota, count)) break;
      if (beliefScore(t, models, s.mood, settings) > 0) { picks.push(t); traces.push({ key: t.key, mode: 'crowd' }); }
    }
    const rest = pool.filter(t => !crowd.has(t.key));
    // Taste map: each listener's Gaussian-process model, then probe / focus / fun-guard selection.
    const gps = this.tasteModels(s), votes = s.run.votes;
    const byTrack = new Map();
    for (const v of votes) { if (!byTrack.has(v.trackKey)) byTrack.set(v.trackKey, []); byTrack.get(v.trackKey).push(v); }
    const recentPositives = [...byTrack.values()].map(g => s.profileIds.every(p => g.some(v => v.profileId === p && isPositive(v.vote))));
    const history = Math.min(...gps.map(g => g.count)) - byTrack.size;
    const recentGenres = s.served.slice(-GenreWindow).map(k => this.store.tracks.get(k)?.genres).filter(Boolean);
    const ctx = { progress: s.served.length / Math.max(1, s.planned), adventure: settings.adventure, playlistLength: settings.playlistLength,
      recentPositives, historyCount: Math.max(0, history), recentGenres, range: settings.range, rng: this.rng, disliked: dislikedGenres(models),
      // Groups (web 3.1): the slot leans towards whoever the session has served least, with a "nobody hates it" veto.
      group: s.profileIds.length >= 2 && settings.groupMix > 0
        ? { lambda: settings.groupMix, champion: championOf(s.profileIds.map(p => votes.filter(v => v.profileId === p && isPositive(v.vote)).length), s.served.length) } : null };
    const want = count - picks.length, r = pick(rest, want, gps, this.taste.itemOf, ctx);
    s.lastPhase = r.phase;
    let got = r.picks, tr = r.trace;
    // Steering (named artists, picked decades) lifts those songs; this keeps them to about half of the samples.
    if (settings.seedArtists?.length || settings.decades?.length) {
      const isSteer = steerOf(settings), recent = s.served.slice(-8).map(k => this.store.tracks.get(k)).filter(Boolean);
      let allowed = Math.max(0, Math.round(SteerShare * (recent.length + want)) - recent.filter(isSteer).length);
      const keep = got.filter(t => !isSteer(t) || allowed-- > 0);
      if (keep.length < got.length) {
        const taken = new Set(keep.map(t => t.key));
        const r2 = pick(rest.filter(t => !isSteer(t) && !taken.has(t.key)), got.length - keep.length, gps, this.taste.itemOf, ctx);
        const keys = new Set([...taken, ...r2.picks.map(t => t.key)]);
        tr = [...tr, ...r2.trace].filter(x => keys.has(x.key));
        got = [...keep, ...r2.picks];
      }
    }
    // "More like this": about half of the next few samples come from the songs closest to the one the listener asked about.
    if (s.anchor?.left > 0 && got.length) ({ got, tr } = this.#nearAnchor(s, got, tr, rest, gps[0]));
    picks.push(...got); traces.push(...tr);
    return { picks, traces, crowd };
  }

  #nearAnchor(s, got, tr, rest, gp) {
    const a = this.store.tracks.get(s.anchor.key);
    if (!a) { s.anchor = null; return { got, tr }; }
    const ax = this.taste.itemOf(a), av = gp.selfVar(ax);
    const sim = x => gp.itemKernel(ax, x) / Math.sqrt(av * gp.selfVar(x) || 1);
    const n = Math.min(s.anchor.left, Math.ceil(got.length / 2)), keep = got.slice(0, got.length - n), taken = new Set(keep.map(t => t.key));
    const used = (s.anchor.artists ??= []), artists = new Map([...keep.map(t => [artistKey(t), 1]), ...used.map(k => [k, 1])]), near = [];
    for (const { t, v } of rest.filter(t => !taken.has(t.key) && songId(t) !== songId(a)).map(t => ({ t, v: sim(this.taste.itemOf(t)) })).sort((x, y) => y.v - x.v)) {
      if (near.length >= n) break;
      const k = artistKey(t);
      if (artists.get(k)) continue;   // one song per artist over the whole lean, the asked-about artist included
      artists.set(k, 1); used.push(k); near.push({ t, v });
    }
    // Not enough close songs on hand yet (their artist's neighbours are still downloading): keep the normal picks.
    const fill = got.filter(t => !taken.has(t.key) && !near.some(x => x.t.key === t.key)).slice(0, n - near.length);
    s.anchor.left -= near.length;
    const out = [...keep, ...near.map(x => x.t), ...fill], keys = new Set(out.map(t => t.key));
    return { got: out, tr: [...tr.filter(x => keys.has(x.key) && !near.some(y => y.t.key === x.key)), ...near.map(x => ({ key: x.t.key, mode: 'Like', sim: Math.round(x.v * 1000) / 1000 }))] };
  }

  /**
   * "More like this" (web 3.0): the listener wants more like this sample. The next LikeSpan samples lean towards it
   * (about half of each batch), and its artist's neighbours are fetched and stocked in the background.
   * requeue: samples the page had chosen but not played yet; they go back, so the change is heard at once.
   */
  static LikeSpan = 6;
  moreLike(id, key, requeue = []) {
    const s = this.get(id), t = this.store.tracks.get(key);
    if (!t || !s.served.includes(key)) throw err('Not a sample of this session', 404);
    const voted = new Set(s.run.votes.map(v => v.trackKey));
    let back = 0;
    for (const k of requeue) { const i = s.served.indexOf(k); if (i >= 0 && k !== key && !voted.has(k)) { s.served.splice(i, 1); back++; } }
    s.anchor = { key, left: SessionService.LikeSpan };
    this.store.log('more_like', { run: s.run.id, key, title: t.title, artist: t.artist, requeued: back });
    s.liking = this.prefetcher.stockLike(t).then(keys => { (s.likeKeys ??= []).push(...keys); return keys.length; }).catch(() => 0);
    return { key, left: s.anchor.left, requeued: back };
  }

  toDto(t, names, hookOffset = null) {
    return { key: t.key, clipUrl: 'clip:' + t.key, offset: this.store.clips.get(t.key)?.bestOffsetSec ?? null, title: t.title, artist: t.artist,
      genres: t.genres.map(g => names.get(g) ?? '').filter(Boolean), hookOffset, needsAudio: t.audio == null || t.audioVersion !== AUDIO_VERSION };
  }

  /** The browser couldn't play a served clip: free its slot so the session still reaches its planned length. */
  markLost(id, key) {
    const s = this.get(id), i = s.served.indexOf(key);
    if (i >= 0) { s.served.splice(i, 1); s.lost.add(key); }
    this.store.log('lost', { run: s.run.id, key });
    this.cache.remove(key);
  }

  vote(id, key, profileId, vote, reactionMs, play = null) {
    const s = this.get(id), st = this.store;
    if (!s.profileIds.includes(profileId)) throw err('Profile not in session');
    const t = st.tracks.get(key);
    if (!t) throw err('Unknown track', 404);
    const p = st.profile(profileId), model = st.model(profileId), sampleMs = p.settings.sampleSeconds * 1000;
    (s.undo ??= []).push(this.#snapshot(s, t, profileId));
    if (s.undo.length > SessionService.UndoDepth) s.undo.shift();
    model.applyVote(t, vote, reactionMs, sampleMs, s.mood);
    if (play) model.hook.record(play, vote, reactionMs, sampleMs);
    if (vote === 'Hooked' && play?.offset != null) {
      const marks = (st.hookMarks[key] ??= []).filter(m => m.profileId !== profileId);
      marks.push({ profileId, offsetSec: Math.round(Math.max(0, play.offset) * 100) / 100, at: new Date().toISOString() });
      st.hookMarks[key] = marks;
    }
    if (vote !== 'Skip' && reactionMs > 0) p.avgDecisionMs = 0.9 * p.avgDecisionMs + 0.1 * Math.min(reactionMs, 15000);
    s.run.votes.push({ trackKey: key, profileId, vote, reactionMs, at: new Date().toISOString(), play });
    st.log('vote', { run: s.run.id, key, profile: profileId, vote, rt: reactionMs, at: play?.offset, picker: play?.picker, replays: play?.replays || undefined });
  }

  /**
   * "10 more" on a finished playlist (web 2.8): ranks again with the votes as they stand and appends the best songs
   * not already on it. No network: songs fetched for the playlist are already in the store. Returns the run.
   */
  async more(runId, n = 10, genreNames = new Map()) {
    const st = this.store, run = st.runs.find(r => r.id === runId);
    if (!run) throw err('Unknown run', 404);
    const s = { run, profileIds: run.profileIds.filter(id => st.profiles.some(p => p.id === id)), mood: run.mood };
    if (!s.profileIds.length) throw err('The listener of this run is gone', 409);
    const settings = { ...this.settings(s), playlistLength: run.playlist.length + n };
    const taste = s.profileIds.map(p => this.taste.build(p, run.mood));
    const none = { done: Promise.resolve(), expansion: new Map(), seeds: [] };
    const ranked = await this.builder.build(run, this.models(s), settings, genreNames, taste, this.taste.itemOf, none);
    const have = new Set(run.playlist.map(p => songId(p.track)));
    const extra = ranked.filter(i => !have.has(songId(i.track))).slice(0, n);
    run.playlist.push(...extra);
    st.log('more', { run: run.id, added: extra.length });
    st.saveSoon(300);
    return { run, added: extra.length };
  }

  /** Votes that can be taken back, newest last. Each snapshot holds only what one vote can change. */
  static UndoDepth = 5;
  #snapshot(s, t, profileId) {
    const st = this.store, m = st.model(profileId), p = st.profile(profileId), ak = artistKey(t);
    const ctxs = s.mood === Mood.Any ? [GLOBAL] : [GLOBAL, s.mood];
    return { key: t.key, profileId, votes: s.run.votes.length,
      beliefs: ctxs.flatMap(c => features(t).map(f => [c, f, m.get(c, f)?.slice() ?? null])),
      kills: t.genres.map(g => [g, m.genreKills[g]]),
      sets: ['rejected', 'loved', 'kept', 'seen', 'hookedTracks'].map(k => [k, m[k].has(t.key)]),
      artist: [ak, m.artistNames[ak], m.artistIds[ak]],
      hook: JSON.parse(JSON.stringify(m.hook)), avg: p.avgDecisionMs, marks: st.hookMarks[t.key] ? JSON.parse(JSON.stringify(st.hookMarks[t.key])) : undefined };
  }

  /**
   * "Undo": takes back every vote cast on this sample (the most recent one) and restores what those votes changed,
   * so the sample can be heard and judged again. Returns { key, undone } (undone = number of votes taken back).
   */
  undo(id, key) {
    const s = this.get(id), st = this.store, stack = s.undo ?? [];
    if (!stack.length || stack.at(-1).key !== key) throw err('Only the most recent sample can be undone', 409);
    let undone = 0;
    while (stack.length && stack.at(-1).key === key) {
      const u = stack.pop(), m = st.model(u.profileId);
      for (const [c, f, v] of u.beliefs) {
        if (v) m.get(c, f, true).splice(0, 2, ...v);
        else if (m.contexts[c]) { delete m.contexts[c][f]; if (!Object.keys(m.contexts[c]).length) delete m.contexts[c]; }
      }
      for (const [g, w] of u.kills) { if (w == null) delete m.genreKills[g]; else m.genreKills[g] = w; }
      for (const [k, had] of u.sets) { if (had) m[k].add(key); else m[k].delete(key); }
      const [ak, name, aid] = u.artist;
      if (ak) { if (name == null) delete m.artistNames[ak]; else m.artistNames[ak] = name; if (aid == null) delete m.artistIds[ak]; else m.artistIds[ak] = aid; }
      m.hook = new HookTuning(u.hook);
      st.profile(u.profileId).avgDecisionMs = u.avg;
      if (u.marks === undefined) delete st.hookMarks[key]; else st.hookMarks[key] = u.marks;
      s.run.votes.splice(u.votes);
      undone++;
    }
    if (s.anchor?.key === key) s.anchor = null;   // "more like this" came with the vote being taken back
    st.log('undo', { run: s.run.id, key, votes: undone });
    return { key, undone };
  }

  feedback(runId, tags, note) {
    const r = this.store.runs.find(x => x.id === runId);
    if (!r) throw err('Unknown run', 404);
    const clean = [...new Set((tags ?? []).map(t => String(t).trim()).filter(t => t.length > 0 && t.length <= 40))].slice(0, 12);
    note = typeof note === 'string' && note.trim() ? note.trim().slice(0, 1000) : null;
    r.feedback = { tags: clean, note, at: new Date().toISOString() };
    this.store.log('feedback', { run: runId, tags: clean, note });
    this.store.saveSoon(100);
    return r;
  }

  /** Artists the playlist is being built around (for the "Building your playlist" screen). */
  building(id) { const s = this.get(id); return { seeds: s.gathering?.seeds ?? [] }; }

  playoff(id) {
    const s = this.get(id), seen = new Set(), liked = [];
    for (const v of s.run.votes) if (isPositive(v.vote) && !seen.has(v.trackKey)) { seen.add(v.trackKey); const t = this.store.tracks.get(v.trackKey); if (t) liked.push(t); }
    // Sampling is over: start fetching the playlist's extra songs now, while the listener does the playoff.
    s.gathering ??= this.builder.gather(s.run, this.models(s), this.settings(s));
    // Kid mode skips the playoff: short runs, and "A or B" is hard for a small child to follow.
    const pairs = this.settings(s).kid ? [] : PlaylistBuilder.playoffPairs(liked, this.models(s), s.mood, this.settings(s));
    s.pairs = pairs.map(([a, b]) => [a.key, b.key]);
    return pairs;
  }

  duel(id, winner, loser) {
    const s = this.get(id);
    if (!s.pairs.some(([a, b]) => (a === winner && b === loser) || (a === loser && b === winner))) throw err('Not a playoff pair');
    const w = this.store.tracks.get(winner), l = this.store.tracks.get(loser);
    for (const m of this.models(s)) m.applyDuel(w, l, s.mood);
  }

  async finish(id, names) {
    const s = this.get(id), st = this.store;
    s.run.playlist = await this.builder.build(s.run, this.models(s), this.settings(s), names, this.tasteModels(s), this.taste.itemOf, s.gathering);
    s.run.finishedAt = new Date().toISOString();
    const m = this.match(s);
    if (m) (st.pairs[pairKey(s.profileIds[0], s.profileIds[1])] ??= []).push({ runId: s.run.id, at: new Date().toISOString(), compatibility: m.compatibility, bothLiked: m.bothLiked, samples: m.samples });
    st.runs.push(s.run);
    st.log('finish', { run: s.run.id, served: s.served.length, votes: s.run.votes.length, lost: s.lost.size,
      match: m ? { compatibility: m.compatibility, bothLiked: m.bothLiked, samples: m.samples } : null,
      playlist: s.run.playlist.map(p => ({ key: p.track.key, title: p.track.title, artist: p.track.artist, score: p.score, why: p.why })) });
    // Judged once: the clip has done its job, unless it hooked someone and another listener hasn't heard it yet.
    const keep = new Set(this.crowdKeep());
    for (const k of new Set(s.run.votes.map(v => v.trackKey))) if (!keep.has(k)) this.cache.remove(k);
    if (s.group) { this.onGroupEnd?.(); this.prefetcher.activeProfiles = [s.profileIds[0]]; }
    await st.saveAll();
    this.sessions.delete(id);
    this.prefetcher.kick();
    return s.run;
  }
}

