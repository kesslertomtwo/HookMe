// YouTube playlist export: port of YouTube.cs for the browser. Sign-in is Google Identity Services' token flow in the
// page (app.js), which hands over a 1-hour access token: no client secret, no refresh token is stored here.
// Quota (Google's rules since 1 June 2026): search.list has its own bucket of 100 calls a day; every other call draws on
// 10,000 units a day (playlist and playlist-item inserts cost 50). Both are per Google project and reset at midnight
// Pacific. Searches are the scarce one: a fresh 30-song playlist uses 30 of the 100. So song → video matches are cached
// in store.ytMatches ("" = searched, nothing official), and an export that runs out of searches stops in order and can
// be finished later into the same playlist (run.youTube = { playlistId, added: [keys] }).
import { norm } from './model.js';

export const InsertCost = 50, DailyUnits = 10_000, DailySearches = 100;
export const Scope = 'https://www.googleapis.com/auth/youtube';
const API = 'https://www.googleapis.com/youtube/v3/';

const decode = s => String(s ?? '').replace(/&(amp|lt|gt|quot|#39|#x27|apos);/g, (_, e) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", '#x27': "'", apos: "'" })[e]);
const word = (text, w) => new RegExp(`\\b${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(text);

/**
 * Prefers official sources: auto-generated "Artist - Topic" channels (label-supplied audio), VEVO, the artist's own
 * channel; penalises covers, karaoke, live, sped-up and reaction uploads (unless the song title says so itself).
 */
export function scoreOfficial(videoTitle, channel, artist, title) {
  const vt = videoTitle.toLowerCase(), ch = channel.toLowerCase();
  const na = norm(artist), nt = norm(title), nch = norm(channel);
  let s = 0;
  if (!norm(videoTitle).includes(nt)) s -= 4;
  if (ch.endsWith(' - topic') && nch.startsWith(na)) s += 6;
  else if (ch.includes('vevo') && nch.startsWith(na)) s += 5;
  else if (nch === na || nch === na + 'official' || nch === 'the' + na) s += 4;
  else if (ch.includes('vevo')) s += 1;
  if (vt.includes('official')) s += 1.5;
  if (vt.includes(artist.toLowerCase())) s += 0.5;
  const tl = title.toLowerCase();
  for (const bad of ['cover', 'karaoke', 'live', 'remix', 'sped up', 'slowed', 'reaction', '8d', 'nightcore', 'instrumental', 'lyrics'])
    if (word(vt, bad) && !word(tl, bad)) s -= bad === 'lyrics' ? 1 : 3;
  return s;
}

export function pickOfficial(result, artist, title) {
  let best = null, bestScore = -Infinity;
  for (const it of result?.items ?? []) {
    const sc = scoreOfficial(decode(it.snippet?.title), decode(it.snippet?.channelTitle), artist, title);
    if (sc > bestScore) { bestScore = sc; best = it.id?.videoId ?? null; }
  }
  return bestScore >= 2 ? best : null;   // below this it's probably a cover or a fan upload
}

export const pacificDay = (d = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);

export class YouTubeExporter {
  /** fetchFn: window.fetch (tests pass a fake). */
  constructor(store, fetchFn) { this.store = store; this.fetch = fetchFn; }

  get clientId() { return this.store.youtube?.clientId ?? null; }
  setClientId(id) {
    id = String(id ?? '').trim();
    if (id && !/^[\w-]+\.apps\.googleusercontent\.com$/.test(id)) throw Object.assign(new Error('That doesn\'t look like a client ID. It ends in .apps.googleusercontent.com'), { status: 400 });
    this.store.youtube = { ...(this.store.youtube ?? {}), clientId: id || null };
  }

  quota() { const q = this.store.youtube?.quota; return q?.day === pacificDay() ? q : { day: pacificDay(), used: 0, searches: 0 }; }
  quotaLeft() { const q = this.quota(); return { units: DailyUnits - q.used, searches: DailySearches - (q.searches ?? 0) }; }
  spend(units, searches = 0) {
    const y = this.store.youtube ??= {};
    y.quota = this.quota();
    y.quota.used += units; y.quota.searches = (y.quota.searches ?? 0) + searches;
  }
  /** What exporting (or finishing) this run would take: songs still to add, units and searches. */
  estimate(run, fresh = false) {
    const cont = !fresh && run.youTube?.playlistId, done = new Set(cont ? run.youTube.added : []);
    const todo = run.playlist.filter(i => !done.has(i.track.key));
    const searches = todo.filter(i => !(i.track.key in this.store.ytMatches)).length;
    return { songs: todo.length, units: (cont ? 0 : InsertCost) + InsertCost * todo.length, searches, continuing: !!cont, left: this.quotaLeft() };
  }

  async call(method, path, token, body) {
    const r = await this.fetch(API + path, { method, headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const text = await r.text();
    if (r.status === 401) throw Object.assign(new Error('YouTube sign-in expired. Tap the button again to reconnect.'), { status: 401 });
    if (r.status === 404) throw Object.assign(new Error(`YouTube error 404: ${text.slice(0, 300)}`), { status: 404 });
    if (!r.ok) {
      const quota = /quotaExceeded|rateLimitExceeded|dailyLimitExceeded/.test(text);
      throw Object.assign(new Error(quota ? "YouTube's daily limit for this app is used up; it resets at midnight Pacific time." : `YouTube error ${r.status}: ${text.slice(0, 300)}`), { status: 502, quota });
    }
    return text ? JSON.parse(text) : {};
  }

  /**
   * Adds the run's songs, in order, to a private playlist: a new one, or (unless `fresh`) the one an earlier export
   * of this run started. Stops at the first song it can't look up because today's searches are gone; the rest can be
   * added later. Returns { playlistUrl, added, total, remaining, notFound, quotaUsed: { units, searches } }.
   */
  async export(run, title, token, { fresh = false, onProgress = () => {} } = {}) {
    const est = this.estimate(run, fresh), left = this.quotaLeft();
    if (est.songs === 0) return this.#result(run, 0, [], { units: 0, searches: 0 });
    const done0 = new Set(est.continuing ? run.youTube.added : []);
    const firstNeedsSearch = !(run.playlist.find(i => !done0.has(i.track.key)).track.key in this.store.ytMatches);
    if (left.units < (est.continuing ? 0 : InsertCost) + InsertCost || (firstNeedsSearch && left.searches < 1))
      throw Object.assign(new Error(`YouTube's daily limit for this app is used up (${Math.max(0, left.searches)} of ${DailySearches} song lookups and ${Math.max(0, left.units).toLocaleString()} units left). It resets at midnight Pacific time.`), { status: 400 });
    if (!est.continuing) run.youTube = null;   // only now: a refused fresh copy keeps the unfinished one
    const used = { units: 0, searches: 0 };
    const spend = (u, q = 0) => { used.units += u; used.searches += q; this.spend(u, q); };
    if (!run.youTube) {
      const created = await this.call('POST', 'playlists?part=snippet,status', token, {
        snippet: { title, description: `Made by HookMe from ${run.votes.length} gut calls on ${run.startedAt.slice(0, 10)}.` },
        status: { privacyStatus: 'private' },
      });
      spend(InsertCost);
      run.youTube = { playlistId: created.id, added: [] };
      run.youTubePlaylistUrl = `https://www.youtube.com/playlist?list=${created.id}`;
    }
    const done = new Set(run.youTube.added), todo = run.playlist.filter(i => !done.has(i.track.key)), notFound = [];
    let added = 0;
    for (const [n, { track: t }] of todo.entries()) {
      onProgress(n, todo.length);
      const videoId = await this.#lookup(t, token, used);
      if (videoId == null) break;   // today's searches are gone
      if (videoId !== '') {
        if (this.quotaLeft().units < InsertCost) break;
        try { await this.call('POST', 'playlistItems?part=snippet', token, { snippet: { playlistId: run.youTube.playlistId, resourceId: { kind: 'youtube#video', videoId } } }); }
        catch (e) {
          if (e.status === 404) { run.youTube = null; run.youTubePlaylistUrl = null; throw Object.assign(new Error('That playlist is no longer on YouTube. Tap the button again to make a new one.'), { status: 404 }); }
          if (e.quota) { this.spend(this.quotaLeft().units, 0); break; }
          throw e;
        }
        spend(InsertCost);
        added++;
      } else notFound.push(`${t.artist} – ${t.title}`);
      run.youTube.added.push(t.key);   // looked at: added, or no official upload (counted once, not retried)
    }
    return this.#result(run, added, notFound, used);
  }

  /** The official upload for a song: cached match, else one search (null when today's searches are gone). */
  async #lookup(t, token, used) {
    if (this.store.ytMatches[t.key] != null) return this.store.ytMatches[t.key];
    if (this.quotaLeft().searches < 1) return null;
    let res;
    try { res = await this.call('GET', `search?part=snippet&type=video&videoCategoryId=10&maxResults=6&q=${encodeURIComponent(`${t.artist} ${t.title}`)}`, token); }
    catch (e) { if (e.quota) { this.spend(0, this.quotaLeft().searches); return null; } throw e; }   // Google says the searches are gone: believe it
    this.spend(0, 1); used.searches++;
    return this.store.ytMatches[t.key] = pickOfficial(res, t.artist, t.title) ?? '';
  }

  /**
   * "Play on YouTube" without saving anything (web 3.0): the songs already matched to an official upload, in playlist
   * order, as YouTube's untitled-queue link (watch_videos, up to 50 videos). Costs no quota and needs no sign-in.
   */
  static QueueMax = 50;
  queue(run) {
    const ids = [], missing = [];
    for (const { track: t } of run.playlist) {
      const v = this.store.ytMatches[t.key];
      if (v) ids.push(v); else if (v == null) missing.push(t.key);
    }
    const take = ids.slice(0, YouTubeExporter.QueueMax);
    return { songs: take.length, unmatched: missing.length, noOfficial: run.playlist.length - ids.length - missing.length,
      url: take.length ? `https://www.youtube.com/watch_videos?video_ids=${take.join(',')}` : null };
  }

  /** Looks up the songs not matched yet (searches only: nothing is inserted), so the queue link can play them. */
  async match(run, token) {
    const used = { units: 0, searches: 0 };
    for (const { track: t } of run.playlist) if (this.store.ytMatches[t.key] == null && await this.#lookup(t, token, used) == null) break;
    return { ...this.queue(run), looked: used.searches, left: this.quotaLeft() };
  }

  get auto() { return !!this.store.youtube?.auto; }
  setAuto(on) { this.store.youtube = { ...(this.store.youtube ?? {}), auto: !!on }; }

  #result(run, added, notFound, used) {
    const remaining = run.playlist.length - (run.youTube?.added.length ?? 0);
    return { playlistUrl: run.youTubePlaylistUrl, added, remaining, notFound, quotaUsed: used, left: this.quotaLeft() };
  }
}
