// Share a playlist as a link: the whole list travels in the URL's #fragment (never sent to any server), deflated and
// base64url-encoded. 30 songs come to roughly 700–1,000 characters, fine for a text message.
// Format v1: { v: 1, t: title, b: by (name or null), m: mood, at: 'YYYY-MM-DD', s: [[artist, title, artistId], ...] }
export const SHARE_PREFIX = '#p=';
const MAX_SONGS = 100, MAX_TEXT = 120;

const b64url = bytes => { let s = ''; for (const b of bytes) s += String.fromCharCode(b); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };
const unb64url = str => { const s = atob(str.replace(/-/g, '+').replace(/_/g, '/')); return Uint8Array.from(s, c => c.charCodeAt(0)); };
async function pipe(bytes, stream) { return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer()); }
const clip = (x, n = MAX_TEXT) => String(x ?? '').slice(0, n);

/** list: [{ artist, title, artistId }]. Returns the fragment, starting with "#p=". */
export async function encodeShare({ title, by, mood, at, songs }) {
  const o = { v: 1, t: clip(title), b: by ? clip(by, 40) : null, m: mood ?? 'Any', at: clip(at, 10),
    s: songs.slice(0, MAX_SONGS).map(x => [clip(x.artist), clip(x.title), clip(x.artistId, 40)]) };
  const json = new TextEncoder().encode(JSON.stringify(o));
  if (typeof CompressionStream === 'function') return SHARE_PREFIX + 'z' + b64url(await pipe(json, new CompressionStream('deflate-raw')));
  return SHARE_PREFIX + 'j' + b64url(json);
}

/** The fragment (with or without "#p=") → { title, by, mood, at, songs } or null if it isn't a valid share. */
export async function decodeShare(fragment) {
  try {
    let s = String(fragment ?? '');
    if (s.startsWith(SHARE_PREFIX)) s = s.slice(SHARE_PREFIX.length);
    if (s.length > 20000) return null;
    const kind = s[0], bytes = unb64url(s.slice(1));
    const json = kind === 'z' ? await pipe(bytes, new DecompressionStream('deflate-raw')) : kind === 'j' ? bytes : null;
    if (!json) return null;
    const o = JSON.parse(new TextDecoder().decode(json));
    if (o?.v !== 1 || !Array.isArray(o.s)) return null;
    const songs = o.s.slice(0, MAX_SONGS).filter(x => Array.isArray(x) && x[0] && x[1])
      .map(([artist, title, artistId]) => ({ artist: clip(artist), title: clip(title), artistId: clip(artistId, 40) }));
    if (!songs.length) return null;
    return { title: clip(o.t) || 'A HookMe playlist', by: o.b ? clip(o.b, 40) : null, mood: String(o.m ?? 'Any'), at: clip(o.at, 10), songs };
  } catch { return null; }
}

/** Up to n artists from a shared list, most songs first, as seed artists ({ id, name }). Apple ids ("am:…") resolve by name later. */
export function shareSeeds(songs, n = 5) {
  const count = new Map();
  for (const x of songs) if (/^[\w:-]{1,40}$/.test(x.artistId)) { const c = count.get(x.artistId) ?? { id: x.artistId, name: x.artist, n: 0 }; c.n++; count.set(x.artistId, c); }
  return [...count.values()].sort((a, b) => b.n - a.n).slice(0, n).map(({ id, name }) => ({ id, name }));
}
