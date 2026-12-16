// Session votes → playlist with a reason per track: port of Playlist.cs (taste-map path, ranker, exports).
import { artistKey, beliefScore, isPositive, songId, langAllowed, cleanOk } from './model.js';
import { joint, groupJoint, TasteGP } from './taste.js';
import { byPopularityFit } from './discovery.js';

/** Diversity and confidence penalties (tuned in the lab simulator; see LEDGER). */
export const Lambda = 0.15, Caution = 0.3;

/**
 * group (3+ listeners, web 3.1): { lambda }. Each slot's champion is the member the playlist has served least so far
 * (sum of their like-chances over the songs already chosen); vetoed songs (someone predicted to hate it) come last.
 */
export function rank(candidates, gps, k, group = null) {
  const lam = group && gps.length >= 2 ? group.lambda ?? 0 : 0;
  const scored = candidates.map(c => { const p = gps.map(g => g.predict(c.x)), j = joint(p); return { ...c, p, score: j.mu - Caution * j.sd }; })
    .sort((a, b) => b.score - a.score).slice(0, Math.max(k * 6, 60));
  if (scored.length === 0) return [];
  const ref = scored[0].x, norm = Math.max(1e-9, gps[0].itemKernel(ref, ref));
  const chosen = [], perArtist = new Map(), served = gps.map(() => 0);
  while (chosen.length < k && scored.length > 0) {
    let best = -1, bestV = -Number.MAX_VALUE, bestVeto = true;
    const champion = lam > 0 ? served.indexOf(Math.min(...served)) : 0;
    for (let i = 0; i < scored.length; i++) {
      if ((perArtist.get(scored[i].x.artistKey) ?? 0) >= 2) continue;
      const maxSim = chosen.length === 0 ? 0 : Math.max(...chosen.map(c => gps[0].itemKernel(c.x, scored[i].x))) / norm;
      let base = scored[i].score, veto = false;
      if (lam > 0) { const j = groupJoint(scored[i].p, { lambda: lam, champion }); base = j.mu - Caution * j.sd; veto = !!j.vetoed; }
      const v = base - Lambda * maxSim;
      if (best < 0 || (bestVeto && !veto) || (veto === bestVeto && v > bestV)) { bestV = v; best = i; bestVeto = veto; }
    }
    if (best < 0) break;
    const c = scored.splice(best, 1)[0];
    chosen.push(c);
    c.p.forEach((x, i) => { served[i] += TasteGP.pLike(x); });
    perArtist.set(c.x.artistKey, (perArtist.get(c.x.artistKey) ?? 0) + 1);
  }
  return chosen.map(c => ({ t: c.t, score: c.score }));
}

/** Intensity from the fingerprint (loudness + rhythmic density); null without audio. */
export const intensity = x => x.audio?.length === 28 ? x.audio[17] + 0.5 * x.audio[25] + 0.3 * x.audio[16] : null;

/** Arc ordering: low → high (peak at ~2/3) → lower, then no artist twice in a row. */
export function sequence(items, inten, artist) {
  if (items.length < 4 || items.every(i => inten(i) == null)) return [...items];
  const sorted = items.map((it, i) => ({ it, i, v: inten(it) ?? 0 })).sort((a, b) => a.v - b.v || a.i - b.i).map(x => x.it);
  const peak = Math.round(items.length * 2 / 3);
  const rising = [], falling = [];
  for (let i = 0; i < sorted.length; i++)
    if (rising.length < peak && (i % 3 !== 2 || falling.length >= items.length - peak)) rising.push(sorted[i]); else falling.push(sorted[i]);
  falling.reverse();
  const pending = [...rising, ...falling], order = [];
  while (pending.length > 0) {
    const last = order.length > 0 ? artist(order.at(-1)) : null;
    const counts = new Map();
    for (const p of pending) counts.set(artist(p), (counts.get(artist(p)) ?? 0) + 1);
    let crowded = null;
    for (const [a, n] of counts) if (a !== last && n * 2 >= pending.length + 1) { crowded = a; break; }
    let idx = crowded != null ? pending.findIndex(p => artist(p) === crowded) : pending.findIndex(p => artist(p) !== last);
    if (idx < 0) idx = 0;
    order.push(pending.splice(idx, 1)[0]);
  }
  return order;
}

/** "Sounds like X, which you loved": the most similar song this listener rated highly. */
export function soundsLike(x, gp, track) {
  let best = null, sim = -Infinity;
  for (const o of gp.obs) {
    if (o.y < 0.4 || o.x.key === x.key) continue;
    const s = gp.itemKernel(o.x, x);
    if (s > sim) { sim = s; best = o; }
  }
  const t = best && sim >= 0.35 ? track(best.x.key) : null;
  if (!t) return null;
  const verb = best.y >= 1 ? 'hooked you' : best.y >= 0.7 ? 'you loved' : 'you kept';
  return `Sounds like ${t.title} by ${t.artist}, which ${verb}`;
}

const hookWhy = (hooked, people, duo) => !duo ? 'It hooked you' : hooked === people ? 'It hooked both of you' : 'It hooked one of you, and the other liked it';
const likeWhy = (loves, people, duo) => !duo ? (loves > 0 ? 'You loved this sample' : 'You kept this sample')
  : loves === people ? 'You both loved this sample' : loves > 0 ? 'Loved by one of you, kept by the other' : 'You both kept this sample';

function genreWhy(t, models, names) {
  let best = null, mean = -1;
  for (const g of t.genres) { const m = Math.min(...models.map(x => x.genreMean(g))); if (m > mean) { mean = m; best = g; } }
  if (t.genres.length === 0 || mean < 0.55) return 'A wildcard that fits your settings';
  return `${names.get(best) ?? 'This genre'} is landing with you (${Math.round(mean * 100)}% fit)`;
}

export class PlaylistBuilder {
  constructor(catalog, store) { this.cat = catalog; this.store = store; }

  /** How long finish() still waits for the artist expansion before building from what has arrived. */
  static GatherWaitMs = 4000;

  /**
   * Network part of the playlist: other songs by the artists that landed, then their neighbours. Started when
   * sampling ends (playoff), so it runs while the listener is busy; the map fills as answers arrive.
   * Returns { expansion: Map(key → {t, why}), done: Promise, seeds: [artist names] }.
   */
  gather(run, models, s) {
    const expansion = new Map(), add = (t, why) => { if (!expansion.has(t.key)) expansion.set(t.key, { t, why }); };
    const seedSeen = new Set(), seeds = [];
    for (const l of this.liked(run, models)) { const k = artistKey(l.track); if (!seedSeen.has(k)) { seedSeen.add(k); seeds.push(l.track); } }
    const one = async seed => {
      try {
        for (const t of await this.cat.artistTop(seed.artistId, seed.artist, 4, seed.genres, seed.artist)) add(t, `More from ${seed.artist}, which you liked`);
        const related = byPopularityFit(await this.cat.relatedArtists(seed.artistId, seed.artist), s).slice(0, 3);
        await Promise.all(related.map(async rel => {
          for (const t of await this.cat.artistTop(rel.id, rel.name, 2, seed.genres, seed.artist)) add(t, `Sounds like ${seed.artist}`);
        }));
      } catch { /* the pool still fills the playlist */ }
    };
    const top = seeds.slice(0, 6);
    return { expansion, seeds: top.map(t => t.artist), done: Promise.all(top.map(one)) };
  }

  /** Tracks everyone liked in this session: hooks, then loves, before keeps. */
  liked(run, models) {
    const duo = models.length > 1, by = new Map();
    for (const v of run.votes) { if (!by.has(v.trackKey)) by.set(v.trackKey, []); by.get(v.trackKey).push(v); }
    return [...by].filter(([, g]) => g.every(v => isPositive(v.vote)) && new Set(g.map(v => v.profileId)).size === models.length)
      .map(([k, g]) => ({ track: this.store.tracks.get(k), love: g.filter(v => v.vote === 'Love' || v.vote === 'Hooked').length, hooked: g.filter(v => v.vote === 'Hooked').length }))
      .filter(x => x.track)
      .sort((a, b) => b.hooked - a.hooked || b.love - a.love)
      .map(x => ({ track: x.track, score: 1, why: x.hooked > 0 ? hookWhy(x.hooked, models.length, duo) : likeWhy(x.love, models.length, duo) }));
  }

  async build(run, models, s, names, taste, itemOf, gathering = null) {
    const duo = models.length > 1, st = this.store;
    gathering ??= this.gather(run, models, s);
    let timer;
    await Promise.race([gathering.done, new Promise(r => { timer = setTimeout(r, PlaylistBuilder.GatherWaitMs); })]);
    clearTimeout(timer);
    const liked = this.liked(run, models);
    // Snapshot: answers that arrive after the deadline must not change the list while it is being ranked.
    const expansion = new Map(gathering.expansion);
    const add = (t, why) => { if (!expansion.has(t.key)) expansion.set(t.key, { t, why }); };
    // The unsampled pool fills any gap.
    const likedKeys = new Set(liked.map(l => l.track.key));
    for (const t of st.tracks.values())
      if (!likedKeys.has(t.key) && !t.source.startsWith('calib:') && !models.some(m => m.seen.has(t.key))) add(t, '');
    const slots = Math.max(0, s.playlistLength - liked.length);
    // Never a hated genre or an excluded language, and each song once even when two sources list it.
    // (The C# taste path lacks both filters: fix the lab too when it is next touched.)
    const songs = new Set(liked.map(l => songId(l.track)));
    for (const m of models) for (const k of m.seen) { const t = st.tracks.get(k); if (t) songs.add(songId(t)); }
    const candidates = [...expansion.values()].map(x => x.t).filter(t => {
      if (likedKeys.has(t.key) || t.genres.some(g => s.hatedGenres.includes(g) || models.some(m => m.sunk(g))) || !langAllowed(t, s) || !cleanOk(t, s)) return false;
      const id = songId(t);
      if (songs.has(id)) return false;
      songs.add(id);
      return true;
    });
    for (const t of candidates) if (!st.tracks.has(t.key)) st.tracks.set(t.key, t);

    const ranked = rank(candidates.map(t => ({ t, x: itemOf(t) })), taste, slots, taste.length >= 2 && s.groupMix > 0 ? { lambda: s.groupMix } : null);
    const items = liked.slice(0, s.playlistLength);
    for (const { t, score } of ranked) {
      let why = expansion.get(t.key).why;
      if (!duo && (why === '' || why.startsWith('Sounds like'))) why = soundsLike(itemOf(t), taste[0], k => st.tracks.get(k)) ?? why;
      if (why === '' && t.source.startsWith('playlist:') && t.seedArtist) why = `Often playlisted with ${t.seedArtist}`;
      if (why === '') why = t.source.startsWith('bridge:') && duo ? 'A bridge between your two tastes' : genreWhy(t, models, names);
      items.push({ track: t, score: Math.round(score * 1000) / 1000, why });
    }
    return sequence(items, i => intensity(itemOf(i.track)), i => artistKey(i.track));
  }

  /** Head-to-head tie-breakers: pairs of liked tracks whose scores are close. */
  static playoffPairs(liked, models, mood, s, maxPairs = 5) {
    const ranked = liked.map((t, i) => ({ t, i, sc: beliefScore(t, models, mood, s) })).sort((a, b) => b.sc - a.sc || a.i - b.i);
    const pairs = [];
    for (let i = 0; i + 1 < ranked.length && pairs.length < maxPairs; i += 2)
      if (Math.abs(ranked[i].sc - ranked[i + 1].sc) < 0.15 && artistKey(ranked[i].t) !== artistKey(ranked[i + 1].t)) pairs.push([ranked[i].t, ranked[i + 1].t]);
    return pairs;
  }
}

// ---------- exports ----------
export function csvCell(v) {
  v = v ?? '';
  if (v.length > 0 && '=+-@'.includes(v[0])) v = "'" + v;   // would run as a formula in Excel
  return /[,"\r\n]/.test(v) ? `"${v.replaceAll('"', '""')}"` : v;
}
/** CSV that Soundiiz and TuneMyMusic import into Amazon Music. ISRC makes matching exact where present. */
export const amazonCsv = items => 'Title,Artist,Album,ISRC\r\n' +
  items.map(i => [i.track.title, i.track.artist, i.track.album, i.track.isrc ?? ''].map(csvCell).join(',') + '\r\n').join('');
export const amazonSearchUrl = t => 'https://music.amazon.com/search/' + encodeURIComponent(`${t.artist} ${t.title}`);
export const youTubeSearchUrl = t => 'https://www.youtube.com/results?search_query=' + encodeURIComponent(`${t.artist} ${t.title} official`);
