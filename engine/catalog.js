// Music metadata + preview sources: port of Catalog.cs (Deezer, Apple charts, iTunes previews, RegionalCatalog).
// Deezer has no CORS, so the browser reaches it through JSONP; Apple RSS and iTunes Search allow direct fetch.
// All network access goes through an injected transport { jsonp(url), json(url) } so tests can fake it.
import { newTrack, norm, clamp } from './model.js';

/** Spaces requests so we stay under a provider's rate limit (Deezer: 50 requests / 5 s). */
export class Throttle {
  constructor(gapMs) { this.gap = gapMs; this.next = 0; this.chain = Promise.resolve(); }
  wait() {
    const p = this.chain.then(async () => {
      const w = this.next - Date.now();
      if (w > 0) await new Promise(r => setTimeout(r, w));
      this.next = Date.now() + this.gap;
    });
    this.chain = p.catch(() => {});
    return p;
  }
}

export class CatalogError extends Error {}

const nullIfEmpty = s => (typeof s === 'string' && s.trim()) ? s : null;
const idStr = v => String(v ?? '');

export class DeezerCatalog {
  static Base = 'https://api.deezer.com';
  constructor(http, { gapMs = 120, quotaBackoffMs = 5000 } = {}) {
    this.http = http; this.throttle = new Throttle(gapMs); this.quotaBackoff = quotaBackoffMs; this.chartCache = new Map();
  }

  async get(path) {
    for (let attempt = 0; ; attempt++) {
      await this.throttle.wait();
      const sep = path.includes('?') ? '&' : '?';
      let root;
      try { root = await this.http.jsonp(`${DeezerCatalog.Base}${path}${sep}output=jsonp`); }
      catch (e) { throw new CatalogError(`Deezer unreachable on ${path}: ${e.message ?? e}`); }
      if (root?.error) {
        // code 4 = quota exceeded: back off once, then give up.
        if (attempt === 0 && root.error.code === 4) { await new Promise(r => setTimeout(r, this.quotaBackoff)); continue; }
        throw new CatalogError(`Deezer error on ${path}: ${JSON.stringify(root.error)}`);
      }
      return root;
    }
  }

  async genres() {
    const r = await this.get('/genre');
    return (r.data ?? []).map(g => ({ id: +g.id, name: g.name ?? '' })).filter(g => g.id !== 0);
  }

  /** Deezer localises charts by the caller's IP; country can't change that. */
  async genreChart(genreId, limit) {
    const key = `${genreId}:${limit}`, hit = this.chartCache.get(key);
    if (hit && Date.now() - hit.at < 6 * 3600e3) return hit.tracks;
    const r = await this.get(`/chart/${genreId}/tracks?limit=${limit}`);
    const list = (r.data ?? []).map(e => DeezerCatalog.parseTrack(e, [genreId], `chart:${genreId}`, null));
    this.chartCache.set(key, { at: Date.now(), tracks: list });
    return list;
  }

  async relatedArtists(artistId) {
    const r = await this.get(`/artist/${encodeURIComponent(artistId)}/related?limit=20`);
    return (r.data ?? []).map(a => ({ id: idStr(a.id), name: a.name ?? '', fans: a.nb_fan ?? 0 }));
  }

  async artistTop(artistId, limit, genreHint, seedArtist) {
    const r = await this.get(`/artist/${encodeURIComponent(artistId)}/top?limit=${limit}`);
    return (r.data ?? []).map(e => DeezerCatalog.parseTrack(e, genreHint, `artist:${artistId}`, seedArtist));
  }

  async refresh(t) {
    if (!t.key.startsWith('dz:')) return null;
    const e = await this.get(`/track/${t.key.slice(3)}`);
    const y = typeof e.release_date === 'string' && e.release_date.length >= 4 ? parseInt(e.release_date.slice(0, 4), 10) : NaN;
    const ex = typeof e.explicit_lyrics === 'boolean' ? e.explicit_lyrics : t.explicit;
    return { ...t, previewUrl: 'preview' in e ? nullIfEmpty(e.preview) : t.previewUrl, isrc: 'isrc' in e ? nullIfEmpty(e.isrc) : t.isrc,
      year: y > 1900 ? y : t.year, explicit: ex, explicitChecked: t.explicitChecked || typeof e.explicit_lyrics === 'boolean' };
  }

  async searchPlaylists(query, limit) {
    const r = await this.get(`/search/playlist?limit=${limit}&q=${encodeURIComponent(query)}`);
    return (r.data ?? []).map(p => ({ id: idStr(p.id), title: p.title ?? '' }));
  }

  async artistPlaylists(artistId, limit) {
    const r = await this.get(`/artist/${encodeURIComponent(artistId)}/playlists?limit=${limit}`);
    return (r.data ?? []).map(p => ({ id: idStr(p.id), title: p.title ?? '' }));
  }

  async playlistTracks(playlistId, limit, genres, seed) {
    const r = await this.get(`/playlist/${encodeURIComponent(playlistId)}/tracks?limit=${limit}`);
    return (r.data ?? []).filter(e => e.artist).map(e => DeezerCatalog.parseTrack(e, genres, 'playlist:' + playlistId, seed));
  }

  /** Artist search for "name a few artists you like". */
  async searchArtists(q, limit = 6) {
    const r = await this.get(`/search/artist?limit=${limit}&q=${encodeURIComponent(q)}`);
    return (r.data ?? []).map(a => ({ id: idStr(a.id), name: a.name ?? '', fans: a.nb_fan ?? 0, picture: a.picture_small ?? null }));
  }

  /** An artist's genres, from the album of their top song (Deezer keeps genres on albums, not artists). */
  async artistGenres(artistId) {
    const top = await this.get(`/artist/${encodeURIComponent(artistId)}/top?limit=1`), albumId = top.data?.[0]?.album?.id;
    if (!albumId) return [];
    const al = await this.get(`/album/${encodeURIComponent(albumId)}`);
    const g = (al.genres?.data ?? []).map(x => +x.id).filter(x => x > 0);
    return g.length ? g : al.genre_id > 0 ? [+al.genre_id] : [];
  }

  async findArtistId(name) {
    const r = await this.get(`/search/artist?limit=5&q=${encodeURIComponent(name)}`);
    const list = r.data ?? [], want = norm(name);
    const hit = list.find(a => norm(a.name) === want) ?? list[0];
    return hit ? idStr(hit.id) : null;
  }

  async findTrack(artist, title) {
    const r = await this.get(`/search?limit=5&q=${encodeURIComponent(`artist:"${artist}" track:"${title}"`)}`);
    const na = norm(artist), nt = norm(title);
    return (r.data ?? []).map(e => DeezerCatalog.parseTrack(e, [], 'search', null))
      .find(t => norm(t.artist).includes(na) && norm(t.title).startsWith(nt)) ?? null;
  }

  static parseTrack(e, genres, source, seed) {
    return newTrack({
      key: 'dz:' + idStr(e.id),
      title: nullIfEmpty(e.title_short) ?? e.title ?? '',
      artist: e.artist?.name ?? '', artistId: idStr(e.artist?.id),
      album: typeof e.album === 'object' && e.album ? e.album.title ?? '' : '',
      previewUrl: nullIfEmpty(e.preview), rank: typeof e.rank === 'number' ? e.rank : 0,
      genres: [...(genres ?? [])], source, seedArtist: seed,
      explicit: typeof e.explicit_lyrics === 'boolean' ? e.explicit_lyrics : null, explicitChecked: typeof e.explicit_lyrics === 'boolean',
    });
  }
}

/** Fallback preview source when Deezer has none. Apple's Search API: free, no key, ~20 calls/minute. */
export class ItunesPreviews {
  constructor(http, gapMs = 3100) { this.http = http; this.throttle = new Throttle(gapMs); }
  async find(artist, title, country) {
    await this.throttle.wait();
    const url = `https://itunes.apple.com/search?media=music&entity=song&limit=8&country=${encodeURIComponent(country)}&term=${encodeURIComponent(artist + ' ' + title)}`;
    return ItunesPreviews.bestMatch(await this.http.json(url), artist, title);
  }
  /** true / false, or null when Apple has no matching song. trackExplicitness: explicit | cleaned | notExplicit. */
  async explicit(artist, title, country) {
    await this.throttle.wait();
    const url = `https://itunes.apple.com/search?media=music&entity=song&limit=8&country=${encodeURIComponent(country)}&term=${encodeURIComponent(artist + ' ' + title)}`;
    const r = ItunesPreviews.match(await this.http.json(url), artist, title);
    return r?.trackExplicitness ? r.trackExplicitness === 'explicit' : null;
  }
  static match(root, artist, title) {
    const na = norm(artist), nt = norm(title);
    return (root?.results ?? []).find(r => { const ra = norm(r.artistName), rt = norm(r.trackName);
      return ra.length > 0 && rt.length > 0 && (ra.includes(na) || na.includes(ra)) && (rt.startsWith(nt) || nt.startsWith(rt)); }) ?? null;
  }
  static bestMatch(root, artist, title) {
    const na = norm(artist), nt = norm(title);
    for (const r of root?.results ?? []) {
      const ra = norm(r.artistName), rt = norm(r.trackName);
      if ((ra.includes(na) || na.includes(ra)) && ra.length > 0 && (rt.startsWith(nt) || nt.startsWith(rt)) && rt.length > 0 && nullIfEmpty(r.previewUrl))
        return r.previewUrl;
    }
    return null;
  }
}

/** Apple's per-country, per-genre Top Songs feed (keyless legacy iTunes RSS), previews included. */
export class AppleCharts {
  /** Deezer genre id → Apple genre id. Unmapped genres fall back to Deezer. */
  // Removed in web 1.1: African (2), Asian (16) and Indian (81) all pointed at Apple's "World" chart (19), a grab-bag
  // (Hawaiian, Irish, klezmer, Tchaikovsky) drawn three times as often and labelled "Asian Music". Soul & Funk (169)
  // shared R&B's chart. These now use Deezer's own genre charts.
  static FromDeezer = { 132: 14, 116: 18, 152: 21, 113: 17, 165: 15, 85: 20, 106: 7, 466: 10, 144: 24, 129: 11, 98: 5, 173: 16,
    464: 1153, 153: 2, 75: 1122, 95: 4, 197: 12, 84: 6 };
  static Retired = ['apple:2', 'apple:16', 'apple:81', 'apple:169'];
  constructor(http) { this.http = http; this.cache = new Map(); }

  async topSongs(country, deezerGenre, limit) {
    const appleGenre = AppleCharts.FromDeezer[deezerGenre];
    if (appleGenre == null) return [];
    const cc = (country?.length === 2 ? country : 'US').toLowerCase(), key = `${cc}:${appleGenre}:${limit}`, hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < 6 * 3600e3) return hit.tracks;
    const list = AppleCharts.parse(await this.http.json(`https://itunes.apple.com/${cc}/rss/topsongs/limit=${clamp(limit, 1, 100)}/genre=${appleGenre}/json`), deezerGenre);
    this.cache.set(key, { at: Date.now(), tracks: list });
    return list;
  }

  static parse(root, deezerGenre) {
    const str = (e, ...path) => { for (const p of path) { if (!e || typeof e !== 'object' || !(p in e)) return null; e = e[p]; } return typeof e === 'string' ? e : null; };
    const entries = root?.feed?.entry;
    if (!entries) return [];
    const result = [];
    let pos = 0;
    for (const e of Array.isArray(entries) ? entries : [entries]) {
      pos++;
      const id = str(e, 'id', 'attributes', 'im:id'), title = str(e, 'im:name', 'label'), artist = str(e, 'im:artist', 'label');
      if (id == null || title == null || artist == null) continue;
      let preview = null;
      const links = e.link == null ? [] : Array.isArray(e.link) ? e.link : [e.link];
      for (const l of links) {
        const a = l?.attributes;
        if (a?.href && (a['im:assetType'] === 'preview' || a.rel === 'enclosure')) preview = a.href;
      }
      const artistHref = str(e, 'im:artist', 'attributes', 'href') ?? '';
      const artistId = artistHref.split('?')[0].replace(/\/+$/, '').split('/').findLast(x => /^\d+$/.test(x));
      const date = str(e, 'im:releaseDate', 'label');
      const y = date && date.length >= 4 ? parseInt(date.slice(0, 4), 10) : NaN;
      result.push(newTrack({
        key: 'it:' + id, title, artist, artistId: artistId ? 'am:' + artistId : 'am:' + norm(artist),
        album: str(e, 'im:collection', 'im:name', 'label') ?? '', previewUrl: preview,
        rank: Math.trunc(1_000_000 / (1 + (pos - 1) * 0.05)),   // chart position → popularity
        year: Number.isFinite(y) ? y : null, genres: [deezerGenre], source: `apple:${deezerGenre}`,
      }));
    }
    return result;
  }
}

/**
 * The live catalog: regional genre charts from Apple (falling back to Deezer), everything else from Deezer.
 * Resolves Apple artist ids to Deezer ids by name so related-artist expansion works for both.
 */
export class RegionalCatalog {
  constructor(dz, apple) { this.dz = dz; this.apple = apple; this.artistIds = new Map(); this.lastWarning = null; this.playlists = true; }
  genres() { return this.dz.genres(); }
  searchPlaylists(q, limit) { return this.dz.searchPlaylists(q, limit); }

  async genreChart(genreId, limit, country) {
    if (genreId in AppleCharts.FromDeezer) {
      try {
        const list = await this.apple.topSongs(country, genreId, limit);
        if (list.length > 0) return list;
        this.lastWarning = `No ${country} chart for genre ${genreId}; used Deezer`;
      } catch (e) { this.lastWarning = `Apple charts unavailable (${e.message ?? e}); used Deezer`; }
    }
    return this.dz.genreChart(genreId, limit);
  }

  async deezerArtist(id, name) {
    if (!id.startsWith('am:')) return id;
    const key = norm(name);
    if (this.artistIds.has(key)) return this.artistIds.get(key);
    const found = await this.dz.findArtistId(name);
    this.artistIds.set(key, found);
    return found;
  }
  async relatedArtists(artistId, artistName) { const id = await this.deezerArtist(artistId, artistName); return id ? this.dz.relatedArtists(id) : []; }
  async artistTop(artistId, artistName, limit, genreHint, seed) { const id = await this.deezerArtist(artistId, artistName); return id ? this.dz.artistTop(id, limit, genreHint, seed) : []; }
  async artistPlaylists(artistId, artistName, limit) { const id = await this.deezerArtist(artistId, artistName); return id ? this.dz.artistPlaylists(id, limit) : []; }
  searchArtists(q, limit) { return this.dz.searchArtists(q, limit); }
  async artistGenres(artistId, artistName) { const id = await this.deezerArtist(artistId, artistName); return id ? this.dz.artistGenres(id) : []; }
  playlistTracks(id, limit, genres, seed) { return this.dz.playlistTracks(id, limit, genres, seed); }

  /**
   * Is the song explicit? Deezer knows for its own songs; Apple's chart feed doesn't say, so its songs are looked up on
   * Deezer, then on Apple's search. Returns true / false, or null when nobody knows (treated as not clean).
   */
  async explicitOf(t, country, itunes) {
    if (typeof t.explicit === 'boolean') return t.explicit;
    try {
      if (t.key.startsWith('dz:')) return (await this.dz.refresh(t))?.explicit ?? null;
      const hit = await this.dz.findTrack(t.artist, t.title);
      if (typeof hit?.explicit === 'boolean') return hit.explicit;
    } catch { /* try Apple */ }
    try { return itunes ? await itunes.explicit(t.artist, t.title, country) : null; } catch { return null; }
  }

  /** Apple tracks keep Apple's preview (it doesn't expire); Deezer supplies the ISRC for the Amazon export. */
  async refresh(t) {
    if (t.key.startsWith('dz:')) return this.dz.refresh(t);
    const hit = await this.dz.findTrack(t.artist, t.title);
    if (!hit) return t;
    const fresh = await this.dz.refresh(hit);
    return { ...t, isrc: fresh?.isrc ?? t.isrc, year: t.year ?? fresh?.year ?? null,
      explicit: typeof t.explicit === 'boolean' ? t.explicit : fresh?.explicit ?? null, explicitChecked: t.explicitChecked || typeof fresh?.explicit === 'boolean' };
  }
}

/** Browser transport: JSONP for Deezer, fetch for Apple. */
export function browserHttp({ timeoutMs = 15000 } = {}) {
  let n = 0;
  const withTimeout = (p, what) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`timeout: ${what}`)), timeoutMs))]);
  return {
    jsonp(url) {
      return new Promise((res, rej) => {
        const cb = `__hm${Date.now().toString(36)}${n++}`, s = document.createElement('script');
        const timer = setTimeout(() => { window[cb] = () => {}; s.remove(); rej(new Error(`timeout: ${url}`)); }, timeoutMs);
        const done = () => { clearTimeout(timer); delete window[cb]; s.remove(); };
        window[cb] = d => { done(); res(d); };
        s.onerror = () => { done(); rej(new Error('script blocked')); };
        s.src = `${url}&callback=${cb}`;
        document.head.appendChild(s);
      });
    },
    async json(url) {
      const r = await withTimeout(fetch(url), url);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.json();
    },
    async bytes(url) {
      const r = await withTimeout(fetch(url), url);
      return { status: r.status, type: r.headers.get('content-type'), body: r.ok ? new Uint8Array(await r.arrayBuffer()) : null };
    },
  };
}
