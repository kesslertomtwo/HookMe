// YouTube playlist export: port of YouTube.cs for the browser. Sign-in is Google Identity Services' token flow in the
// page (app.js), which hands over a 1-hour access token: no client secret, no refresh token is stored here.
// Quota: search = 100 units, insert = 50, 10,000 a day per Google project, reset at midnight Pacific.
// Song → video matches are cached in store.ytMatches ("" = searched, nothing official) to save quota.
import { norm } from './model.js';

export const SearchCost = 100, InsertCost = 50, DailyQuota = 10_000;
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

  quotaLeft() { const q = this.store.youtube?.quota; return !q || q.day !== pacificDay() ? DailyQuota : DailyQuota - q.used; }
  spend(units) {
    const y = this.store.youtube ??= {};
    if (y.quota?.day !== pacificDay()) y.quota = { day: pacificDay(), used: 0 };
    y.quota.used += units;
  }
  estimate(items) { return InsertCost + items.reduce((a, i) => a + InsertCost + (i.track.key in this.store.ytMatches ? 0 : SearchCost), 0); }

  async call(method, path, token, body) {
    const r = await this.fetch(API + path, { method, headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const text = await r.text();
    if (r.status === 401) throw Object.assign(new Error('YouTube sign-in expired. Tap the button again to reconnect.'), { status: 401 });
    if (!r.ok) throw Object.assign(new Error(text.includes('quotaExceeded') ? 'YouTube daily quota used up; try again after midnight Pacific.' : `YouTube error ${r.status}: ${text.slice(0, 300)}`), { status: 502 });
    return text ? JSON.parse(text) : {};
  }

  /** Creates a private playlist with the run's songs. Returns { playlistUrl, added, notFound, quotaUsed }. */
  async export(run, title, token, onProgress = () => {}) {
    const items = run.playlist, cost = this.estimate(items);
    if (cost > this.quotaLeft())
      throw Object.assign(new Error(`This export needs about ${cost} YouTube quota units; ${this.quotaLeft()} left today (resets midnight Pacific). Try a shorter playlist or tomorrow.`), { status: 400 });
    let spent = 0;
    const created = await this.call('POST', 'playlists?part=snippet,status', token, {
      snippet: { title, description: `Made by HookMe from ${run.votes.length} gut calls on ${run.startedAt.slice(0, 10)}.` },
      status: { privacyStatus: 'private' },
    });
    spent += InsertCost; this.spend(InsertCost);
    const playlistId = created.id;
    let added = 0;
    const notFound = [];
    for (const [n, { track: t }] of items.entries()) {
      onProgress(n, items.length);
      let videoId = this.store.ytMatches[t.key];
      if (videoId == null) {
        const res = await this.call('GET', `search?part=snippet&type=video&videoCategoryId=10&maxResults=6&q=${encodeURIComponent(`${t.artist} ${t.title}`)}`, token);
        spent += SearchCost; this.spend(SearchCost);
        videoId = pickOfficial(res, t.artist, t.title) ?? '';
        this.store.ytMatches[t.key] = videoId;
      }
      if (videoId === '') { notFound.push(`${t.artist} – ${t.title}`); continue; }
      await this.call('POST', 'playlistItems?part=snippet', token, { snippet: { playlistId, resourceId: { kind: 'youtube#video', videoId } } });
      spent += InsertCost; this.spend(InsertCost);
      added++;
    }
    run.youTubePlaylistUrl = `https://www.youtube.com/playlist?list=${playlistId}`;
    return { playlistUrl: run.youTubePlaylistUrl, added, notFound, quotaUsed: spent };
  }
}
