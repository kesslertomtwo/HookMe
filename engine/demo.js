// Offline catalog for trying the app (and testing it) without network: port of DemoCatalog.cs.
// Previews are generated tones, served through the transport under the "demo-audio:" scheme.
import { newTrack } from './model.js';

const G = [[132, 'Pop'], [152, 'Rock'], [116, 'Rap/Hip Hop'], [113, 'Dance'], [129, 'Jazz'], [98, 'Classical'], [84, 'Country'],
  [464, 'Metal'], [81, 'Indian Music'], [165, 'R&B']].map(([id, name]) => ({ id, name }));
const WORDS = ['Neon', 'River', 'Static', 'Velvet', 'Ghost', 'Summer', 'Engine', 'Paper', 'Glass', 'Orbit', 'Copper', 'Midnight', 'Signal', 'Harbor', 'Fever'];
export const hash = s => { let h = 0x811c9dc5; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); } return h >>> 0; };
const artistName = (g, n) => `${G.find(x => x.id === g).name.split('/')[0]} Act ${String.fromCharCode(65 + n)}`;
const fans = n => 10 ** (2 + n % 5);

function make(g, artist, i) {
  const key = `demo:${g}-${artist}-${i}`;
  return newTrack({ key, title: `${WORDS[(g + i) % WORDS.length]} ${WORDS[(artist * 7 + i * 3) % WORDS.length]}`, artist: artistName(g, artist),
    artistId: `${g}-${artist}`, album: 'Demo Sessions', previewUrl: 'demo-audio:' + key, rank: 10 ** (2 + artist % 5),
    year: 1970 + (artist * 13 + i) % 55, genres: [g], source: `chart:${g}`,
    explicit: (g + artist * 3 + i) % 7 === 0, explicitChecked: true });   // about 1 in 7 demo songs is "explicit"
}
const parse = id => { const p = String(id).split('-'); return p.length === 2 && /^\d+$/.test(p[0]) && /^\d+$/.test(p[1]) ? [+p[0], +p[1]] : null; };

export class DemoCatalog {
  constructor() { this.lastWarning = null; this.playlists = true; }
  async genres() { return G.map(g => ({ ...g })); }
  async genreChart(g, limit) { return Array.from({ length: Math.min(limit, 40) }, (_, i) => make(g, i % 10, i)); }
  async relatedArtists(id) {
    const p = parse(id); if (!p) return [];
    const [g, n] = p;
    return [1, 2, 3, 4, 5].map(d => ({ id: `${g}-${(n + d) % 10}`, name: artistName(g, (n + d) % 10), fans: fans(n + d) }));
  }
  async artistTop(id, _name, limit, _genres, seed) {
    const p = parse(id); if (!p) return [];
    return Array.from({ length: limit }, (_, k) => ({ ...make(p[0], p[1], 100 + k), seedArtist: seed ?? null, source: `artist:${id}` }));
  }
  async searchArtists(q, limit = 6) {
    const want = q.trim().toLowerCase();
    return G.flatMap(g => [...Array(10).keys()].map(n => ({ id: `${g.id}-${n}`, name: artistName(g.id, n), fans: fans(n), picture: null })))
      .filter(a => want && a.name.toLowerCase().includes(want)).slice(0, limit);
  }
  async artistGenres(id) { const p = parse(id); return p ? [p[0]] : []; }
  async explicitOf(t) { return typeof t.explicit === 'boolean' ? t.explicit : null; }
  async refresh(t) { return { ...t, previewUrl: 'demo-audio:' + t.key, isrc: 'DEMO' + String(hash(t.key) % 1e8).padStart(8, '0') }; }
  async searchPlaylists(q) { return [{ id: `${G[hash(q) % G.length].id}-all`, title: q }]; }
  async artistPlaylists(id) {
    const p = parse(id); if (!p) return [];
    return [{ id: `${p[0]}-pair${p[1] >> 1}`, title: 'Late night mix' }, { id: `${p[0]}-all`, title: 'Best of the genre' }];
  }
  async playlistTracks(id, limit, _genres, seed) {
    const [g, rest] = id.split('-');
    const artists = rest.startsWith('pair') ? [+rest.slice(4) * 2, +rest.slice(4) * 2 + 1] : [...Array(10).keys()];
    return artists.flatMap(a => [200, 201, 202].map(i => ({ ...make(+g, a % 10, i), seedArtist: seed ?? null }))).slice(0, limit);
  }
}

/** 30 s of 8 kHz mono tone whose pitch follows the key and whose loudness swells mid-clip, like a chorus. */
export function demoWav(key) {
  const rate = 8000, secs = 30, seed = hash(key), f0 = 110 + seed % 330, peak = 8 + seed % 14, n = rate * secs;
  const buf = new ArrayBuffer(44 + n * 2), v = new DataView(buf);
  const w = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  w(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); w(8, 'WAVEfmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); w(36, 'data'); v.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) {
    const t = i / rate, env = 0.25 + 0.75 * Math.exp(-(((t - peak) / 3.5) ** 2)), beat = 0.6 + 0.4 * (Math.sin(2 * Math.PI * 2 * t) > 0 ? 1 : 0);
    v.setInt16(44 + i * 2, Math.trunc(9000 * env * beat * (Math.sin(2 * Math.PI * f0 * t) + 0.4 * Math.sin(2 * Math.PI * f0 * 1.5 * t)) / 1.4), true);
  }
  return new Uint8Array(buf);
}

/** Wraps a transport so "demo-audio:" URLs return generated WAVs. */
export const withDemoAudio = http => ({ ...http, async bytes(url) {
  if (url.startsWith('demo-audio:')) return { status: 200, type: 'audio/wav', body: demoWav(url.slice(11)) };
  return http.bytes(url);
} });
