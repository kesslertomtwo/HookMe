// Behaviour tests for the browser port (catalog, language, preference model, cache, playlist, full solo flow).
// Cases marked "C#" mirror the lab tests of the same name. Run: node --test tests/engine.test.mjs tests/port.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detect, allowed, UNKNOWN } from '../engine/lang.js';
import { norm, newTrack, PreferenceModel, delta, features, popularity, similarity, sessionSize, defaultSettings, cleanSettings, converge, Mood } from '../engine/model.js';
import { AppleCharts, DeezerCatalog, RegionalCatalog, ItunesPreviews } from '../engine/catalog.js';
import { memoryBackend } from '../engine/store.js';
import { chooseEvictions, wanted, ClipCache } from '../engine/prefetch.js';
import { sequence, csvCell, amazonCsv } from '../engine/playlist.js';
import { pickGenres, genreWeight, titleWords } from '../engine/discovery.js';
import { createEngine } from '../engine/api.js';
import { AppStore } from '../engine/store.js';

const T = (key, genres = [132], artistId = 'a1', o = {}) => newTrack({ key, title: o.title ?? 'Song', artist: o.artist ?? artistId, artistId, genres, rank: o.rank ?? 1000, year: o.year ?? 2010, explicit: false, ...o });

// ---------- language (C# LangTests) ----------
test('language: detects common cases', () => {
  assert.equal(detect('Corazón Partío'), 'es');
  assert.equal(detect('Tití Me Preguntó', 'Un Verano Sin Ti'), 'es');
  assert.equal(detect('Não Sei'), 'pt');
  assert.equal(detect('Shape of You'), 'en');
  assert.equal(detect('Feel It Still'), 'en');
  assert.equal(detect('Ich will'), 'de');
  assert.equal(detect('강남스타일'), 'ko');
  assert.equal(detect('夜に駆ける'), 'ja');
  assert.equal(detect('Кукла колдуна'), 'ru');
});
test('language: stays silent when unsure', () => {
  assert.equal(detect('Despacito'), UNKNOWN);
  assert.equal(detect(''), UNKNOWN);
  assert.equal(detect('Blinding Lights (feat. Bad Bunny)'), UNKNOWN);
  assert.equal(detect('Me Porto Bonito'), UNKNOWN);
});
test('language: settings filter', () => {
  assert.ok(allowed('es', { languages: [] }));
  assert.ok(!allowed('es', { languages: ['en'], allowUnknownLanguage: true }));
  assert.ok(allowed('?', { languages: ['en'], allowUnknownLanguage: true }));
  assert.ok(!allowed('?', { languages: ['en'], allowUnknownLanguage: false }));
});

// ---------- catalog ----------
const FEED = JSON.parse(`{"feed":{"entry":[{"im:name":{"label":"Espresso"},"im:collection":{"im:name":{"label":"Espresso - Single"}},"link":[{"attributes":{"rel":"alternate","type":"text/html","href":"https://music.apple.com/us/album/x?i=1"}},{"im:duration":{"label":"30000"},"attributes":{"title":"Preview","rel":"enclosure","type":"audio/x-m4a","href":"https://audio-ssl.itunes.apple.com/p1.m4a","im:assetType":"preview"}}],"id":{"label":"https://music.apple.com/us/album/x?i=1","attributes":{"im:id":"1739659144"}},"im:artist":{"label":"Sabrina Carpenter","attributes":{"href":"https://music.apple.com/us/artist/sabrina-carpenter/390647681?uo=2"}},"im:releaseDate":{"label":"2024-04-11T00:00:00-07:00"}},{"im:name":{"label":"Second"},"link":{"attributes":{"rel":"enclosure","href":"https://p2.m4a"}},"id":{"attributes":{"im:id":"2"}},"im:artist":{"label":"Band Two"}}]}}`);

test('Apple feed parses like C# (Parses_feed_entries, single/empty)', () => {
  const list = AppleCharts.parse(FEED, 132);
  assert.equal(list.length, 2);
  const t = list[0];
  assert.equal(t.key, 'it:1739659144'); assert.equal(t.title, 'Espresso'); assert.equal(t.artist, 'Sabrina Carpenter');
  assert.equal(t.artistId, 'am:390647681'); assert.equal(t.previewUrl, 'https://audio-ssl.itunes.apple.com/p1.m4a');
  assert.equal(t.year, 2024); assert.deepEqual(t.genres, [132]); assert.equal(t.album, 'Espresso - Single');
  assert.ok(popularity(t) >= popularity(list[1]));
  assert.equal(list[1].previewUrl, 'https://p2.m4a');
  assert.equal(list[1].artistId, 'am:bandtwo');
  assert.equal(AppleCharts.parse({ feed: { entry: { 'im:name': { label: 'Only' }, id: { attributes: { 'im:id': '7' } }, 'im:artist': { label: 'Solo' } } } }, 1).length, 1);
  assert.equal(AppleCharts.parse({ feed: { author: {} } }, 1).length, 0);
});

const DEEZER_CHART = { data: [{ id: 5, title: 'Pegao', rank: 500000, preview: 'https://dz/p.mp3', artist: { id: 9, name: 'Camilo' }, album: { title: 'X' } }] };
const APPLE_FEED = { feed: { entry: [{ 'im:name': { label: 'Espresso' }, id: { attributes: { 'im:id': '11' } }, 'im:artist': { label: 'Sabrina Carpenter', attributes: { href: 'https://music.apple.com/us/artist/s/390647681' } }, link: { attributes: { rel: 'enclosure', href: 'https://a/p.m4a' } } }] } };

function fakeHttp(route) {
  const requests = [];
  const call = async url => { requests.push(url); const u = new URL(url); const r = route(u); if (r instanceof Error) throw r; return r; };
  return { requests, jsonp: url => { assert.ok(url.includes('output=jsonp'), 'Deezer goes through JSONP'); return call(url); }, json: call,
    async bytes(url) { requests.push(url); return route(new URL(url)); } };
}
const regional = http => new RegionalCatalog(new DeezerCatalog(http, { gapMs: 0, quotaBackoffMs: 0 }), new AppleCharts(http));

test('mapped genre uses the region chart (C# Mapped_genre_uses_region_chart)', async () => {
  const http = fakeHttp(u => u.host === 'itunes.apple.com' ? APPLE_FEED : DEEZER_CHART);
  const cat = regional(http);
  assert.deepEqual((await cat.genreChart(132, 50, 'US')).map(t => t.key), ['it:11']);
  assert.equal(http.requests.length, 1);
  assert.ok(http.requests[0].includes('itunes.apple.com/us/rss/topsongs/limit=50/genre=14/json'));
  assert.equal(cat.lastWarning, null);
});

test('Apple failure or unmapped genre falls back to Deezer', async () => {
  const cat = regional(fakeHttp(u => u.host === 'itunes.apple.com' ? new Error('HTTP 503') : DEEZER_CHART));
  assert.deepEqual((await cat.genreChart(132, 50, 'US')).map(t => t.key), ['dz:5']);
  assert.ok(cat.lastWarning.includes('used Deezer'));
  const http2 = fakeHttp(() => DEEZER_CHART);
  assert.deepEqual((await regional(http2).genreChart(999, 50, 'US')).map(t => t.key), ['dz:5']);
  assert.ok(!http2.requests.some(r => r.includes('itunes')));
  const t = (await regional(http2).genreChart(999, 50, 'US'))[0];
  assert.equal(t.title, 'Pegao'); assert.equal(t.artistId, '9'); assert.equal(t.album, 'X'); assert.equal(t.rank, 500000);
});

test('Apple artist is resolved to a Deezer id once', async () => {
  const http = fakeHttp(u => ({
    '/search/artist': { data: [{ id: 1, name: 'Sabrina Carpenters Cover Band' }, { id: 4207, name: 'Sabrina Carpenter' }] },
    '/artist/4207/related': { data: [{ id: 77, name: 'Olivia Rodrigo', nb_fan: 100 }] },
    '/artist/4207/top': DEEZER_CHART,
  })[u.pathname] ?? { error: { code: 800, message: 'no data' } });
  const cat = regional(http);
  assert.deepEqual((await cat.relatedArtists('am:390647681', 'Sabrina Carpenter')).map(a => a.id), ['77']);
  await cat.artistTop('am:390647681', 'Sabrina Carpenter', 3, [132], null);
  assert.equal(http.requests.filter(r => r.includes('/search/artist')).length, 1, 'name lookup cached');
  await cat.artistTop('4207', 'Sabrina Carpenter', 3, [132], null);
  assert.equal(http.requests.filter(r => r.includes('/search/artist')).length, 1, 'Deezer ids need no lookup');
});

test('Apple track refresh gets the ISRC and keeps the Apple preview', async () => {
  const cat = regional(fakeHttp(u => ({
    '/search': { data: [{ id: 321, title: 'Espresso', artist: { id: 4207, name: 'Sabrina Carpenter' } }] },
    '/track/321': { id: 321, isrc: 'USUM72401994', release_date: '2024-04-11', preview: 'https://dz/new.mp3' },
  })[u.pathname]));
  const fresh = await cat.refresh(T('it:11', [132], 'am:1', { title: 'Espresso', artist: 'Sabrina Carpenter', previewUrl: 'https://a/p.m4a', year: null }));
  assert.equal(fresh.isrc, 'USUM72401994'); assert.equal(fresh.previewUrl, 'https://a/p.m4a'); assert.equal(fresh.year, 2024); assert.equal(fresh.key, 'it:11');
});

test('Deezer quota error backs off once, other errors throw', async () => {
  let n = 0;
  const http = fakeHttp(() => (n++ === 0 ? { error: { code: 4 } } : DEEZER_CHART));
  const dz = new DeezerCatalog(http, { gapMs: 0, quotaBackoffMs: 0 });
  assert.equal((await dz.genreChart(1, 10)).length, 1);
  await assert.rejects(new DeezerCatalog(fakeHttp(() => ({ error: { code: 800 } })), { gapMs: 0 }).genres(), /Deezer error/);
});

test('iTunes preview match needs artist and title to agree', () => {
  const root = { results: [{ artistName: 'Other', trackName: 'Hello', previewUrl: 'x' }, { artistName: 'Adele', trackName: 'Hello (Live)', previewUrl: 'https://ok' }] };
  assert.equal(ItunesPreviews.bestMatch(root, 'Adele', 'Hello'), 'https://ok');
  assert.equal(ItunesPreviews.bestMatch(root, 'Adele', 'Skyfall'), null);
});

test('norm strips credits and punctuation', () => {
  assert.equal(norm('Daft Punk (feat. Pharrell)'), 'daftpunk');
  assert.equal(norm('AC/DC'), 'acdc');
  assert.equal(norm('Beyoncé - Live'), 'beyoncé');
});

// ---------- preference model ----------
test('preference: vote deltas, hooked = love × 1.5, skip changes nothing', () => {
  assert.deepEqual(delta('g', 'Love', 1), [1.5, 0]);
  assert.deepEqual(delta('a', 'Hooked', 1), [3, 0]);
  assert.deepEqual(delta("g", "NotThis", 1), [0, 0.25]);
  assert.deepEqual(delta('g', 'KillGenre', 1), [0, 2.5]);
  const m = new PreferenceModel(), t = T('k1', [7], '9', { title: 'Shape of You' });
  m.applyVote(t, 'Skip', 1000, 4000, Mood.Any);
  assert.ok(m.seen.has('k1')); assert.equal(Object.keys(m.contexts).length, 0);
  m.applyVote(t, 'Love', 1000, 4000, Mood.HighBright);
  assert.ok(m.get('*', 'g:7')[0] > 1 && m.get('HighBright', 'g:7')[0] > 1);
  assert.ok(features(t).includes('l:en'));
  m.applyVote(T('k2', [7], '9'), 'KillGenre', 1000, 4000, Mood.Any);
  assert.ok(m.rejected.has('k2'));
});
test('preference: Deezer artist id preferred over Apple id (C#)', () => {
  const m = new PreferenceModel();
  m.applyVote(T('it:1', [1], 'am:55', { artist: 'Muse' }), 'Love', 0, 4000, Mood.Any);
  assert.equal(m.artistIds.muse, 'am:55');
  m.applyVote(T('dz:2', [1], '705', { artist: 'Muse' }), 'Love', 0, 4000, Mood.Any);
  assert.equal(m.artistIds.muse, '705');
  m.applyVote(T('it:3', [1], 'am:55', { artist: 'Muse' }), 'Love', 0, 4000, Mood.Any);
  assert.equal(m.artistIds.muse, '705');
});
test('preference: model survives a JSON round trip; similarity is symmetric and bounded', () => {
  const a = new PreferenceModel(), b = new PreferenceModel();
  for (let i = 0; i < 8; i++) { a.applyVote(T('x' + i, [i % 3], 'ar' + i), 'Love', 500, 4000, Mood.Any); b.applyVote(T('y' + i, [i % 3], 'ar' + i), i % 2 ? 'Love' : 'NotThis', 500, 4000, Mood.Any); }
  const a2 = new PreferenceModel(JSON.parse(JSON.stringify(a)));
  assert.deepEqual([...a2.seen], [...a.seen]); assert.deepEqual(a2.contexts, a.contexts);
  const s1 = similarity(a, b), s2 = similarity(b, a);
  assert.ok(Math.abs(s1 - s2) < 1e-12 && s1 >= 0 && s1 <= 1);
  assert.equal(similarity(a, a2) > 0.5, true);
});
test('settings clamp like the server and session size follows the budget', () => {
  const s = cleanSettings({ sampleSeconds: 99, playlistLength: 1, adventure: 7, country: 'cr', languages: ['en', 'xx'], lovedGenres: [1, 2], hatedGenres: [2] }, ['en', 'es']);
  assert.equal(s.sampleSeconds, 10); assert.equal(s.playlistLength, 5); assert.equal(s.adventure, 1); assert.equal(s.country, 'CR');
  assert.deepEqual(s.languages, ['en']); assert.deepEqual(s.lovedGenres, [1]);
  assert.equal(sessionSize(defaultSettings(), 1500), 32);
});
test('converge: agreement ignores skips; compatibility blends similarity', () => {
  const v = (k, p, vote) => ({ trackKey: k, profileId: p, vote });
  const c = converge([v('1', 'a', 'Love'), v('1', 'b', 'Keep'), v('2', 'a', 'NotThis'), v('2', 'b', 'Love'), v('3', 'a', 'Skip'), v('3', 'b', 'Love')], 'a', 'b', 0.5, null);
  assert.equal(c.samples, 3); assert.equal(c.agree, 1); assert.equal(c.disagree, 1); assert.equal(c.bothLiked, 1);
  assert.equal(c.compatibility, Math.round(100 * (0.6 * 0.5 + 0.4 * 0.5)));
});

// ---------- discovery ----------
test('discovery: hated genres never drawn; range sets how many genres', () => {
  const genres = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(id => ({ id, name: 'g' + id }));
  const s = { ...defaultSettings(), hatedGenres: [3], range: 0 };
  const m = [new PreferenceModel()];
  assert.equal(genreWeight(3, m, s), 0);
  for (let i = 0; i < 30; i++) { const p = pickGenres(genres, m, s); assert.equal(p.length, 2); assert.ok(!p.includes(3)); }
  assert.equal(pickGenres(genres, m, { ...s, range: 1 }).length, 8);
  for (let i = 0; i < 30; i++) assert.ok(pickGenres(genres, m, { ...s, lovedGenres: [7] }).includes(7), 'a loved genre is always drawn');
  const many = pickGenres(genres, m, { ...s, range: 0.5, lovedGenres: [1, 2, 4, 5, 6, 7] });
  assert.equal(many.length, 5); assert.equal(many.filter(g => [1, 2, 4, 5, 6, 7].includes(g)).length >= 3, true);
  assert.deepEqual(titleWords('Best Chill Vibes 2024 - Late Night'), ['chill', 'vibes', 'late', 'night']);
});

// ---------- cache ----------
test('cache: unwanted first, then least recently used, until under the cap', () => {
  const e = (k, bytes, used) => ({ trackKey: k, bytes, lastUsed: new Date(used).toISOString() });
  const v = chooseEvictions([e('a', 100, 3), e('b', 100, 1), e('c', 100, 2), e('bad', 50, 9)], 150, k => k === 'bad');
  assert.deepEqual(v, ['bad', 'b', 'c']);
});
test('cache: expired Deezer link is refreshed once; oversize clips are refused', async () => {
  const store = await AppStore.open(memoryBackend());
  let refreshed = 0;
  const cat = { refresh: async t => { refreshed++; return { ...t, previewUrl: 'https://fresh' }; } };
  const http = { bytes: async url => url === 'https://fresh' ? { status: 200, type: 'audio/mpeg', body: new Uint8Array(10) } : { status: 403, body: null } };
  const cache = new ClipCache(store, http, cat, null);
  const t = T('dz:1', [1], '1', { previewUrl: 'https://old' });
  store.tracks.set(t.key, t);
  assert.equal(await cache.ensure(t, 'US'), true);
  assert.equal(refreshed, 1);
  assert.equal((await cache.get('dz:1')).bytes.length, 10);
  const big = new ClipCache(store, { bytes: async () => ({ status: 200, body: new Uint8Array(3_000_001) }) }, cat, null);
  assert.equal(await big.ensure(T('dz:2', [1], '1', { previewUrl: 'https://x' }), 'US'), false);
});
test('wanted: seen, rejected, hated, sunk genre, calibration and language are out', () => {
  const s = { ...defaultSettings(), hatedGenres: [9], languages: ['en'], allowUnknownLanguage: false };
  const m = new PreferenceModel();
  m.seen.add('seen');
  for (let i = 0; i < 3; i++) m.applyVote(T('kg' + i, [5], 'z' + i), 'KillGenre', 0, 4000, Mood.Any);
  assert.ok(wanted(T('ok', [1], 'x', { title: 'Shape of You' }), [m], s));
  assert.ok(!wanted(T('seen', [1], 'x', { title: 'Shape of You' }), [m], s));
  assert.ok(!wanted(T('h', [9], 'x', { title: 'Shape of You' }), [m], s));
  assert.ok(!wanted(T('sunk', [5], 'x', { title: 'Shape of You' }), [m], s));
  assert.ok(!wanted(T('es', [1], 'x', { title: 'Corazón Partío' }), [m], s));
  assert.ok(!wanted({ ...T('c', [1], 'x', { title: 'Shape of You' }), source: 'calib:1' }, [m], s));
});

// ---------- playlist ----------
test('playlist order: no artist twice in a row when avoidable, loudest near two-thirds', () => {
  const items = ['a', 'a', 'a', 'b', 'b', 'c', 'd', 'e', 'f'].map((ar, i) => ({ ar, v: i }));
  const out = sequence(items, x => x.v, x => x.ar);
  assert.equal(out.length, items.length);
  for (let i = 1; i < out.length; i++) assert.notEqual(out[i].ar, out[i - 1].ar);
  assert.deepEqual(sequence(items.slice(0, 3), x => x.v, x => x.ar), items.slice(0, 3), 'short lists untouched');
});
test('Amazon CSV escapes commas, quotes and formula starts', () => {
  assert.equal(csvCell('=SUM(A1)'), "'=SUM(A1)");
  assert.equal(csvCell('a,"b"'), '"a,""b"""');
  assert.equal(amazonCsv([{ track: { title: 'T', artist: 'A', album: '', isrc: 'X1' } }]), 'Title,Artist,Album,ISRC\r\nT,A,,X1\r\n');
});

// ---------- full solo run on the demo catalog ----------
const noNet = { jsonp: async () => { throw new Error('offline'); }, json: async () => { throw new Error('offline'); }, bytes: async () => { throw new Error('offline'); } };

test('full solo run: start → adaptive samples → playoff → playlist → CSV → history, and it persists', async () => {
  const backend = memoryBackend();
  const e = await createEngine({ backend, http: noNet, demo: true, autostart: false });
  const st = await e.api('/api/state');
  assert.equal(st.profiles.length, 1);
  const me = st.profiles[0].id;
  const genres = await e.api('/api/genres');
  assert.equal(genres.length, 10);
  await e.api(`/api/profiles/${me}/settings`, { method: 'PUT', body: { ...st.profiles[0].settings, budgetMinutes: 1, lovedGenres: [132] } });
  const s = await e.api('/api/session', { method: 'POST', body: { profileIds: [me], mood: 'Any' } });
  assert.ok(s.planned >= 8);
  const seen = new Set();
  let n = 0, hooked = 0;
  while (n < s.planned) {
    const items = await e.api(`/api/session/${s.id}/next?count=2`);
    if (!items.length) break;
    for (const it of items) {
      assert.ok(!seen.has(it.key), 'never the same sample twice'); seen.add(it.key);
      const clip = await e.clip(it.key);
      assert.ok(clip.bytes.length > 1000 && clip.type === 'audio/wav');
      if (it.needsAudio) await e.api('/api/analysis', { method: 'POST', body: { key: it.key, version: 1, vector: Array.from({ length: 28 }, (_, i) => Math.sin(n + i)) } });
      const vote = it.genres.includes('Pop') ? (hooked++ === 0 ? 'Hooked' : 'Love') : n % 2 ? 'NotThis' : 'Keep';
      await e.api(`/api/session/${s.id}/vote`, { method: 'POST', body: { key: it.key, profileId: me, vote, reactionMs: 900, offset: 3.5, picker: 'v2', features: { repeat: 0.9, energy: 0.2 } } });
      n++;
    }
  }
  assert.equal(n, s.planned, 'session reaches its planned length');
  const pairs = await e.api(`/api/session/${s.id}/playoff`, { method: 'POST' });
  for (const p of pairs) await e.api(`/api/session/${s.id}/duel`, { method: 'POST', body: { winner: p.a.key, loser: p.b.key } });
  const run = await e.api(`/api/session/${s.id}/finish`, { method: 'POST' });
  assert.equal(run.playlist.length, 30);
  assert.equal(new Set(run.playlist.map(p => p.key)).size, 30, 'no duplicates');
  assert.ok(run.playlist.every(p => p.why && p.youtube.startsWith('https://www.youtube.com/')));
  assert.ok(hooked > 0, 'a Pop sample was served');
  assert.ok(run.playlist.some(p => p.why === 'It hooked you'));
  const csv = await e.api(`/api/runs/${run.id}/amazon.csv`);
  assert.equal(csv.text.split('\r\n').length, 32);
  assert.ok(csv.text.includes('DEMO'), 'ISRCs filled');
  await e.api(`/api/runs/${run.id}/feedback`, { method: 'POST', body: { tags: ['Bangers'], note: 'ok' } });
  assert.equal((await e.api('/api/runs')).length, 1);
  await assert.rejects(e.api('/api/session', { method: 'POST', body: { profileIds: [me], mood: 'Any', converge: true } }), /relay/);
  await assert.rejects(e.api(`/api/session/${s.id}/next`), e2 => e2.status === 404);
  const hooks = (await e.api('/api/state')).hookFinder[me];
  assert.ok(hooks.stats.v2.samples > 0);
  await e.store.saveAll();

  // Reopen from the same storage: history, votes and learned taste carry over.
  const e2 = await createEngine({ backend, http: noNet, demo: true, autostart: false });
  assert.equal((await e2.api('/api/runs')).length, 1);
  const r2 = await e2.api(`/api/runs/${run.id}`);
  assert.equal(r2.feedback.tags[0], 'Bangers');
  assert.equal(e2.store.model(me).seen.size, e.store.model(me).seen.size);
  assert.ok(e2.store.model(me).genreMean(132) > 0.6, 'loved Pop is remembered');
  assert.ok(e2.store.audioStats.n > 0);
  // Second run starts from the stocked cache and never repeats a judged sample.
  const s2 = await e2.api('/api/session', { method: 'POST', body: { profileIds: [me], mood: 'HighBright' } });
  const more = await e2.api(`/api/session/${s2.id}/next?count=4`);
  assert.equal(more.length, 4);
  for (const it of more) assert.ok(!seen.has(it.key));
});

test('duo on one device: both must like a song for it to lead the playlist', async () => {
  const e = await createEngine({ backend: memoryBackend(), http: noNet, demo: true, autostart: false });
  const a = (await e.api('/api/state')).profiles[0].id;
  const b = (await e.api('/api/profiles', { method: 'POST', body: { name: 'Friend' } })).id;
  await assert.rejects(e.api('/api/profiles', { method: 'POST', body: { name: '' } }), /1–40/);
  await assert.rejects(e.api('/api/session', { method: 'POST', body: { profileIds: [a, a], mood: 'Any' } }), /different/);
  const s = await e.api('/api/session', { method: 'POST', body: { profileIds: [a, b], mood: 'Any' } });
  const items = await e.api(`/api/session/${s.id}/next?count=6`);
  for (const [i, it] of items.entries()) {
    await e.api(`/api/session/${s.id}/vote`, { method: 'POST', body: { key: it.key, profileId: a, vote: 'Love', reactionMs: 800 } });
    await e.api(`/api/session/${s.id}/vote`, { method: 'POST', body: { key: it.key, profileId: b, vote: i < 2 ? 'Keep' : 'NotThis', reactionMs: 800 } });
  }
  const run = await e.api(`/api/session/${s.id}/finish`, { method: 'POST' });
  assert.deepEqual(run.playlist.slice(0, 2).map(p => p.why), ['Loved by one of you, kept by the other', 'Loved by one of you, kept by the other']);
  assert.ok(run.match && run.match.samples === 6 && run.match.bothLiked === 2);
  assert.deepEqual(run.names, ['Me', 'Friend']);
});

test('a clip that fails frees its slot, so the session still reaches its length', async () => {
  const e = await createEngine({ backend: memoryBackend(), http: noNet, demo: true, autostart: false });
  const me = (await e.api('/api/state')).profiles[0].id;
  const s = await e.api('/api/session', { method: 'POST', body: { profileIds: [me], mood: 'Any' } });
  const [first] = await e.api(`/api/session/${s.id}/next?count=1`);
  await e.api(`/api/session/${s.id}/lost`, { method: 'POST', body: { key: first.key } });
  assert.equal(await e.clip(first.key), null, 'lost clip deleted');
  let total = 0;
  for (let i = 0; i < 100 && total < s.planned; i++) total += (await e.api(`/api/session/${s.id}/next?count=4`)).length;
  assert.equal(total, s.planned);
});

test('playlist never includes a hated genre, an excluded language or the same song twice', async () => {
  const e = await createEngine({ backend: memoryBackend(), http: noNet, demo: true, autostart: false });
  const me = (await e.api('/api/state')).profiles[0];
  await e.api(`/api/profiles/${me.id}/settings`, { method: 'PUT', body: { ...me.settings, hatedGenres: [464], budgetMinutes: 1 } });
  // Already in the pool from before the settings changed (as when the background pass runs first):
  // Metal tracks, Spanish tracks, and second copies (other source key) of every pool song.
  for (let i = 0; i < 40; i++) {
    e.store.tracks.set(`x:metal${i}`, newTrack({ key: `x:metal${i}`, title: `Shape of You ${i}`, artist: `Metal Z${i}`, artistId: `464-${i}`, genres: [464, 132], rank: 1e6 }));
    e.store.tracks.set(`x:es${i}`, newTrack({ key: `x:es${i}`, title: `Corazón Partío ${i}`, artist: `Pop Z${i}`, artistId: `132-${i}`, genres: [132], rank: 1e6 }));
  }
  for (const t of [...e.store.tracks.values()].filter(t => t.key.startsWith('demo:')))
    e.store.tracks.set('copy:' + t.key, { ...t, key: 'copy:' + t.key, genres: [...t.genres] });
  const s = await e.api('/api/session', { method: 'POST', body: { profileIds: [me.id], mood: 'Any' } });
  for (let n = 0; n < s.planned;) {
    const items = await e.api(`/api/session/${s.id}/next?count=2`);
    if (!items.length) break;
    for (const it of items) { await e.api(`/api/session/${s.id}/vote`, { method: 'POST', body: { key: it.key, profileId: me.id, vote: 'Love', reactionMs: 700 } }); n++; }
  }
  await e.api(`/api/profiles/${me.id}/settings`, { method: 'PUT', body: { ...me.settings, hatedGenres: [464], languages: ['en'], allowUnknownLanguage: true } });
  const run = await e.api(`/api/session/${s.id}/finish`, { method: 'POST' });
  const tracks = run.playlist.map(p => e.store.tracks.get(p.key));
  assert.ok(tracks.every(t => !t.genres.includes(464)), 'no Metal');
  const voted = new Set(e.store.runs.at(-1).votes.map(v => v.trackKey));
  assert.ok(!run.playlist.some(p => p.key.startsWith('x:es') && !voted.has(p.key)), 'no Spanish from the pool (sampled likes stay)');
  const ids = tracks.map(t => `${t.artist}|${t.title}`);
  assert.equal(new Set(ids).size, ids.length, 'no song twice');
});

test('discovery: an Apple copy of a known Deezer song is not added again', async () => {
  const store = await AppStore.open(memoryBackend());
  const { Discovery } = await import('../engine/discovery.js');
  const d = new Discovery(null, store, null);
  assert.equal(d.merge([T('dz:1', [132], '9', { artist: 'Muse', title: 'Uprising' })], []), 1);
  assert.equal(d.merge([T('it:5', [152], 'am:2', { artist: 'Muse', title: 'Uprising (Live)' })], []), 0);
  assert.deepEqual(store.tracks.get('dz:1').genres, [132, 152]);
});

// ---------- web 1.1: fixes from the first phone trace ----------
test('"not this one" lowers a genre\'s odds but never bans it; only "not this genre" does, and that fades', () => {
  const m = new PreferenceModel();
  for (let i = 0; i < 20; i++) m.applyVote(T('r' + i, [144], 'reg' + i), 'NotThis', 3000, 4000, Mood.Any);
  assert.ok(m.genreMean(144) < 0.25, `mean ${m.genreMean(144)}`);
  assert.ok(!m.sunk(144), 'misses alone never exclude a genre');
  const s = defaultSettings();
  assert.ok(wanted(T('new', [144], 'other', { title: 'Shape of You' }), [m], s), 'still stocked');
  assert.ok(genreWeight(144, [m], s) > 0, 'still drawn by discovery');
  m.applyVote(T('k', [144], 'kk'), 'KillGenre', 1000, 4000, Mood.Any);
  assert.ok(m.sunk(144), 'one decisive "not this genre" excludes it');
  let runs = 0;
  while (m.sunk(144) && runs < 100) { m.decay(); runs++; }
  assert.ok(runs > 3 && runs < 40, `ban faded after ${runs} runs`);
});

test('African, Asian and Indian no longer map to the Apple World chart', async () => {
  const http = fakeHttp(u => u.host === 'itunes.apple.com' ? APPLE_FEED : DEEZER_CHART);
  for (const g of [2, 16, 81, 169]) assert.deepEqual((await regional(http).genreChart(g, 50, 'US')).map(t => t.key), ['dz:5']);
  assert.ok(!http.requests.some(r => r.includes('itunes')));
});

test('repair: models are rebuilt from votes, World-chart leftovers removed, once', async () => {
  const { repair } = await import('../engine/api.js');
  const backend = memoryBackend();
  const store = await AppStore.open(backend);
  store.profiles[0].settings = defaultSettings();
  const reg = Array.from({ length: 12 }, (_, i) => T('it:r' + i, [144], 'r' + i));
  for (const t of reg) store.tracks.set(t.key, t);
  const world = { ...T('it:w1', [16], 'w'), source: 'apple:16' }, judgedWorld = { ...T('it:w2', [16], 'w2'), source: 'apple:16' };
  for (const t of [world, judgedWorld]) store.tracks.set(t.key, t);
  await backend.putClip('it:w1', new Uint8Array(4), 'audio/mp4');
  store.clips.set('it:w1', { trackKey: 'it:w1', bytes: 4, lastUsed: new Date().toISOString() });
  // Old model: the old delta made the genre look loved.
  const old = store.model('me');
  for (const t of reg) { old.seen.add(t.key); const st = old.get('*', 'g:144', true); st[0] += 0.3; }
  store.runs.push({ id: 'r1', profileIds: ['me'], mood: 'Any', votes: [...reg, judgedWorld].map(t => ({ trackKey: t.key, profileId: 'me', vote: 'NotThis', reactionMs: 3000 })), playlist: [] });
  assert.ok(old.genreMean(144) > 0.8);
  repair(store);
  assert.ok(store.model('me').genreMean(144) < 0.3 && !store.model('me').sunk(144), 'rebuilt with the new delta: lower odds, no ban');
  assert.equal(store.model('me').seen.size, 13, 'the judged World track is seen too');
  assert.ok(!store.tracks.has('it:w1') && store.tracks.has('it:w2'), 'unjudged World track gone, judged kept');
  assert.equal(store.clips.has('it:w1'), false);
  const before = store.model('me');
  repair(store);
  assert.equal(store.model('me'), before, 'runs once');
});

test('stocking: no genre takes more than its share of the ready clips, and a lopsided pool triggers new discovery', async () => {
  const { Prefetcher, ClipCache, genreQuota } = await import('../engine/prefetch.js');
  const { Discovery } = await import('../engine/discovery.js');
  const store = await AppStore.open(memoryBackend());
  store.profiles[0].settings = defaultSettings();
  const genres = [1, 2, 3, 4, 5, 6, 7, 8].map(id => ({ id, name: 'g' + id }));
  // Genre 1 has a huge chart; the others have 20 songs each.
  const cat = {
    genres: async () => genres,
    genreChart: async g => Array.from({ length: g === 1 ? 300 : 20 }, (_, i) => newTrack({ key: `k${g}-${i}`, title: `S${g} ${i}`, artist: `A${g}-${i}`, artistId: `${g}-${i}`, genres: [g], rank: 1000, previewUrl: 'https://p', explicit: false })),
    relatedArtists: async () => [], artistTop: async () => [], refresh: async t => t,
  };
  const http = { bytes: async () => ({ status: 200, type: 'audio/mpeg', body: new Uint8Array(100) }) };
  const pf = new Prefetcher(store, new Discovery(cat, store, null, () => 0), new ClipCache(store, http, cat, null), null);
  // Seed the pool with genre 1 only, as a first pass that drew it would.
  for (const t of await cat.genreChart(1)) store.tracks.set(t.key, t);
  await pf.runPass(null);
  const ready = pf.readyTracks(), quota = genreQuota(pf.target(), 0.5);
  const counts = new Map(); for (const t of ready) counts.set(t.genres[0], (counts.get(t.genres[0]) ?? 0) + 1);
  assert.ok(counts.get(1) <= quota, `genre 1 has ${counts.get(1)} > ${quota}`);
  assert.ok(counts.size >= 3, `only ${counts.size} genres stocked`);
});

// ---------- web 1.2: no hang between the playoff and the playlist ----------
test('playlist extras are fetched during the playoff; finish never waits more than the cap', async () => {
  const { PlaylistBuilder } = await import('../engine/playlist.js');
  const e = await createEngine({ backend: memoryBackend(), http: noNet, demo: true, autostart: false });
  const me = (await e.api('/api/state')).profiles[0].id;
  const s = await e.api('/api/session', { method: 'POST', body: { profileIds: [me], mood: 'Any' } });
  for (let n = 0; n < s.planned;) {
    const items = await e.api(`/api/session/${s.id}/next?count=4`);
    if (!items.length) break;
    for (const it of items) { await e.api(`/api/session/${s.id}/vote`, { method: 'POST', body: { key: it.key, profileId: me, vote: n % 2 ? 'Love' : 'NotThis', reactionMs: 800 } }); n++; }
  }
  // Every catalog call now takes 300 ms, like JSONP from a phone.
  let calls = 0;
  const slow = fn => async (...a) => { calls++; await new Promise(r => setTimeout(r, 300)); return fn(...a); };
  e.catalog.artistTop = slow(e.catalog.artistTop.bind(e.catalog));
  e.catalog.relatedArtists = slow(e.catalog.relatedArtists.bind(e.catalog));
  await e.api(`/api/session/${s.id}/playoff`, { method: 'POST' });
  assert.ok((await e.api(`/api/session/${s.id}/building`)).seeds.length > 0);
  const gathering = e.sessions.get(s.id).gathering;
  await gathering.done;                                  // the listener spends this time in the playoff
  assert.ok(gathering.expansion.size > 0, 'extras fetched during the playoff');
  const before = calls, t0 = Date.now();
  const run = await e.api(`/api/session/${s.id}/finish`, { method: 'POST' });
  assert.equal(calls, before, 'no network calls after the playoff');
  assert.ok(Date.now() - t0 < 1500, `finish took ${Date.now() - t0} ms`);
  assert.equal(run.playlist.length, 30);

  // A catalog that never answers can't hold the playlist hostage.
  const s2 = await e.api('/api/session', { method: 'POST', body: { profileIds: [me], mood: 'Any' } });
  for (const it of await e.api(`/api/session/${s2.id}/next?count=4`))
    await e.api(`/api/session/${s2.id}/vote`, { method: 'POST', body: { key: it.key, profileId: me, vote: 'Love', reactionMs: 800 } });
  e.catalog.artistTop = () => new Promise(() => {});
  PlaylistBuilder.GatherWaitMs = 300;
  try {
    const t1 = Date.now();
    const r2 = await e.api(`/api/session/${s2.id}/finish`, { method: 'POST' });
    assert.ok(Date.now() - t1 < 1500, `hung catalog: finish took ${Date.now() - t1} ms`);
    assert.equal(r2.playlist.length, 30, 'the pool still fills the playlist');
  } finally { PlaylistBuilder.GatherWaitMs = 4000; }
});

// ---------- web 1.3: turned-down genres are not variety filler ----------
import { dislikedGenres } from '../engine/model.js';
import { pick, TasteGP, DefaultParams } from '../engine/taste.js';

test('disliked = about four misses with no like (or one "not this genre"); a like in between keeps it open', () => {
  const m = new PreferenceModel(), v = (k, g, vote) => m.applyVote(T(k, [g], 'a' + k), vote, 3000, 4000, Mood.Any);
  for (let i = 0; i < 3; i++) v('c' + i, 71, 'NotThis');
  assert.ok(!dislikedGenres([m]).has(71), 'three misses: not yet');
  v('c3', 71, 'NotThis');
  assert.ok(dislikedGenres([m]).has(71), 'four misses: turned down');
  for (let i = 0; i < 4; i++) v('b' + i, 153, 'NotThis');
  v('b9', 153, 'Love');
  assert.ok(!dislikedGenres([m]).has(153), 'a love keeps the genre open');
  v('k', 65, 'KillGenre');
  assert.ok(dislikedGenres([m]).has(65));
});

test('when the genre cap bites, a liked capped genre beats a turned-down one; without the set it is the C# rule', () => {
  const tr = (key, g) => ({ key, artistKey: key, genres: [g] });
  const pool = [tr('liked', 1), tr('cumbia', 71)];
  const item = t => ({ key: t.key, audio: null, genres: t.genres, artistKey: t.key, pop: 0.5, year: null, lang: '?', ctx: null });
  const gp = new TasteGP([], () => 0, 'Any', { ...DefaultParams });
  const ctx = { progress: 0.9, adventure: 0.3, playlistLength: 30, recentPositives: [true, false, true, true], historyCount: 50,
    recentGenres: [[1], [1], [1]], range: 0.5 };   // genre 1 already at the cap (3)
  assert.equal(pick(pool, 1, [gp], item, ctx).picks[0].key, 'cumbia', 'C# rule: the cap rotates into anything');
  const r = pick(pool, 1, [gp], item, { ...ctx, disliked: new Set([71]) });
  assert.equal(r.picks[0].key, 'liked');
  assert.equal(pick([tr('cumbia', 71)], 1, [gp], item, { ...ctx, disliked: new Set([71]) }).trace[0].disliked, true, 'still plays when nothing else is on hand');
});

test('stocking: turned-down genres shrink to a quarter share, and a narrow stock fetches new genres', async () => {
  const { Prefetcher, ClipCache, genreQuota } = await import('../engine/prefetch.js');
  const { Discovery } = await import('../engine/discovery.js');
  const store = await AppStore.open(memoryBackend());
  store.profiles[0].settings = { ...defaultSettings(), range: 0.5 };
  const genres = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(id => ({ id, name: 'g' + id }));
  const charts = [];
  const cat = {
    genres: async () => genres,
    genreChart: async g => { charts.push(g); return Array.from({ length: 30 }, (_, i) => newTrack({ key: `k${g}-${i}`, title: `S${g} ${i}`, artist: `A${g}-${i}`, artistId: `${g}-${i}`, genres: [g], rank: 1000, previewUrl: 'https://p', explicit: false })); },
    relatedArtists: async () => [], artistTop: async () => [], refresh: async t => t,
  };
  const http = { bytes: async () => ({ status: 200, type: 'audio/mpeg', body: new Uint8Array(100) }) };
  const pf = new Prefetcher(store, new Discovery(cat, store, null, Math.random), new ClipCache(store, http, cat, null), null);
  // Stock holds genres 1–3 only; the listener turned down 2 and 3.
  for (const g of [1, 2, 3]) for (const t of await cat.genreChart(g)) store.tracks.set(t.key, t);
  const m = store.model('me');
  for (const g of [2, 3]) for (let i = 0; i < 5; i++) m.applyVote(T(`x${g}-${i}`, [g], `z${g}${i}`), 'NotThis', 3000, 4000, Mood.Any);
  charts.length = 0;
  await pf.runPass(null);
  const ready = pf.readyTracks(), c = new Map();
  for (const t of ready) c.set(t.genres[0], (c.get(t.genres[0]) ?? 0) + 1);
  const base = genreQuota(pf.target(), 0.5);
  assert.ok((c.get(2) ?? 0) <= Math.ceil(base / 4) && (c.get(3) ?? 0) <= Math.ceil(base / 4), JSON.stringify(Object.fromEntries(c)));
  assert.ok(pf.openGenres([m], store.profiles[0].settings).size >= Prefetcher.genreGoal(store.profiles[0].settings), `open genres ${JSON.stringify(Object.fromEntries(c))}`);
  assert.ok(!charts.includes(2) && !charts.includes(3), 'turned-down genres are not fetched again to widen');
});

// ---------- web 1.4: first samples preloaded on the setup screen ----------
test('warm-up: peek changes nothing; start serves the preloaded picks first and never twice', async () => {
  const e = await createEngine({ backend: memoryBackend(), http: noNet, demo: true, autostart: false });
  const me = (await e.api('/api/state')).profiles[0].id;
  await e.prefetcher.runPass(null);
  const runs = e.store.profile(me).runs, seen = e.store.model(me).seen.size;
  const w = await e.api('/api/warmup', { method: 'POST', body: { profileIds: [me], mood: 'Any', count: 2 } });
  assert.equal(w.length, 2);
  assert.ok(w[0].trace?.mode, 'carries the pick trace');
  assert.equal(e.store.profile(me).runs, runs, 'no run counted'); assert.equal(e.store.model(me).seen.size, seen);
  const again = await e.api('/api/warmup', { method: 'POST', body: { profileIds: [me], mood: 'Any', count: 2 } });
  assert.deepEqual(again.map(x => x.key), w.map(x => x.key), 'same settings, same choice');
  const s = await e.api('/api/session', { method: 'POST', body: { profileIds: [me], mood: 'Any', warm: w.map(x => ({ key: x.key, trace: x.trace })) } });
  assert.deepEqual(s.warm, w.map(x => x.key));
  const next = await e.api(`/api/session/${s.id}/next?count=4`);
  assert.ok(next.every(x => !s.warm.includes(x.key)), 'preloaded samples are not served again');
  // A stale preload (already judged) is ignored.
  const s2 = await e.api('/api/session', { method: 'POST', body: { profileIds: [me], mood: 'Any', warm: [{ key: 'demo:nope' }] } });
  assert.deepEqual(s2.warm, []);
  const picks = e.store.logs.map(l => JSON.parse(l)).filter(l => l.e === 'pick' && l.run === s.id);
  assert.ok(picks.slice(0, 2).every(p => p.mode.endsWith('*')), 'trace marks preloaded picks');
});

// ---------- web 1.8: backup, and import of the PC app's files ----------
test('import: the PC app files (C# JSON) become runs, tracks and a rebuilt taste profile', async () => {
  const e = await createEngine({ backend: memoryBackend(), http: noNet, demo: true, autostart: false });
  // As System.Text.Json writes them (web defaults: camelCase, enums as strings, Popularity serialised, ArtistKey not).
  const tr = (id, title, artist, g) => ({ key: `dz:${id}`, title, artist, artistId: String(id * 10), album: 'A', isrc: null, previewUrl: 'https://x', rank: 400000,
    year: 1998, genres: [g], source: `chart:${g}`, seedArtist: null, audio: null, audioVersion: 0, popularity: 0.93 });
  const tracks = { 'dz:1': tr(1, 'Uprising', 'Muse', 152), 'dz:2': tr(2, 'Shape of You', 'Ed Sheeran', 132), 'dz:3': tr(3, 'Sweat', 'Inner Circle', 144),
    'dz:4': tr(4, 'Ganja', 'Eek-A-Mouse', 144), 'dz:5': tr(5, 'Limb', 'Cutty Ranks', 144), 'dz:6': tr(6, 'Punnany', 'Admiral Bailey', 144) };
  const v = (k, vote) => ({ trackKey: k, profileId: 'me', vote, reactionMs: 1800, at: '2026-12-14T20:00:00+00:00', play: { offset: 9.5, picker: 'v2', features: { repeat: 0.8 }, replays: 0 } });
  const runs = [{ id: 'pcrun1', profileIds: ['me'], mood: 'HighBright', startedAt: '2026-12-14T20:00:00+00:00', finishedAt: '2026-12-14T20:05:00+00:00',
    votes: [v('dz:1', 'Love'), v('dz:2', 'Keep'), v('dz:3', 'NotThis'), v('dz:4', 'NotThis'), v('dz:5', 'NotThis'), v('dz:6', 'NotThis')],
    playlist: [{ track: tracks['dz:1'], score: 1, why: 'You loved this sample' }], youTubePlaylistUrl: null, feedback: { tags: ['Bangers'], note: null, at: '2026-12-14T20:06:00+00:00' } }];
  const profiles = [{ id: 'me', name: 'Me', settings: { ...defaultSettings(), country: 'CR', adventure: 0.6 }, avgDecisionMs: 1700, runs: 4 }];
  // Old model with the old meaning of "not this one" (reggae looks loved): must not survive the import.
  const model = { contexts: { '*': { 'g:144': { a: 4.2, b: 1, mean: 0.81, evidence: 3.2 } } }, rejected: [], loved: [], kept: [], seen: ['dz:1'], hookedTracks: [],
    hook: { weights: { repeat: 0.5, energy: 0.2, lift: 0.1, activity: 0.1, bright: 0.1 }, baseline: 0.55, stats: { v2: { samples: 40, positives: 20, hooked: 3, replays: 1, rewardSum: 12, score: 0.3 } } },
    artistNames: {}, artistIds: {}, artistKeysV2: true };
  const files = [['profiles.json', profiles], ['runs.json', runs], ['tracks.json', tracks], ['model-me.json', model], ['hook-marks.json', { 'dz:1': [{ profileId: 'me', offsetSec: 9.5, at: '2026-12-14T20:01:00+00:00' }] }], ['lan-key.txt', 'secret']]
    .map(([name, j]) => ({ name, text: typeof j === 'string' ? j : '﻿' + JSON.stringify(j) }));
  const r = await e.api('/api/import', { method: 'POST', body: { files } });
  assert.equal(r.runs, 1); assert.equal(r.votes, 6); assert.equal(r.tracks, 6); assert.deepEqual(r.skipped, ['lan-key.txt']);
  const m = e.store.model('me');
  assert.ok(m.genreMean(144) < 0.4, `reggae rebuilt with current rules: ${m.genreMean(144)}`);
  assert.ok(m.loved.has('dz:1') && m.seen.has('dz:6'));
  assert.equal(m.hook.stats.v2.samples, 40, 'hook tuning with more samples wins');
  assert.equal(e.store.profile('me').settings.country, 'US', "this device's settings are kept");
  assert.equal((await e.api('/api/runs')).length, 1);
  assert.equal((await e.api('/api/runs/pcrun1')).feedback.tags[0], 'Bangers');
  assert.equal(e.store.hookMarks['dz:1'].length, 1);
  // Importing the same files again adds nothing.
  await assert.rejects(e.api('/api/import', { method: 'POST', body: { files } }), /Nothing new/);
  await assert.rejects(e.api('/api/import', { method: 'POST', body: { files: [{ name: 'x.json', text: 'not json' }] } }), /Nothing HookMe could use/);
});

test('backup round trip: another device gets the same history and taste', async () => {
  const a = await createEngine({ backend: memoryBackend(), http: noNet, demo: true, autostart: false });
  const me = (await a.api('/api/state')).profiles[0].id;
  const s = await a.api('/api/session', { method: 'POST', body: { profileIds: [me], mood: 'Any' } });
  for (const it of await a.api(`/api/session/${s.id}/next?count=6`))
    await a.api(`/api/session/${s.id}/vote`, { method: 'POST', body: { key: it.key, profileId: me, vote: it.genres.includes('Pop') ? 'Love' : 'NotThis', reactionMs: 900 } });
  await a.api(`/api/session/${s.id}/finish`, { method: 'POST' });
  const f = await a.api('/api/backup');
  assert.ok(f.name.endsWith('.json') && f.text.length > 100);
  assert.ok(!f.text.includes('"logs"'), 'no event log in the backup');
  const b = await createEngine({ backend: memoryBackend(), http: noNet, demo: true, autostart: false });
  const r = await b.api('/api/import', { method: 'POST', body: { files: [{ name: f.name, text: f.text }] } });
  assert.equal(r.runs, 1);
  assert.deepEqual([...b.store.model(me).seen].sort(), [...a.store.model(me).seen].sort());
  for (const g of [132, 152]) assert.ok(Math.abs(b.store.model(me).genreMean(g) - a.store.model(me).genreMean(g)) < 0.05, `genre ${g}`);
});

// ---------- web 1.9: YouTube export (C# YouTubeTests + the export sequence against a fake API) ----------
import { scoreOfficial, pickOfficial, pacificDay, DailyUnits, DailySearches } from '../engine/youtube.js';

test('official-source scoring matches the C# rules', () => {
  const topic = scoreOfficial('Creep', 'Radiohead - Topic', 'Radiohead', 'Creep');
  const vevo = scoreOfficial('Radiohead - Creep (Official Video)', 'RadioheadVEVO', 'Radiohead', 'Creep');
  const fan = scoreOfficial('Creep', 'musiclover99', 'Radiohead', 'Creep');
  const cover = scoreOfficial('Creep (cover)', 'Radiohead - Topic', 'Radiohead', 'Creep');
  const wrong = scoreOfficial('Karma Police', 'Radiohead - Topic', 'Radiohead', 'Creep');
  assert.ok(topic > fan && vevo > fan && topic > cover && topic > wrong);
  assert.ok(scoreOfficial('Staying Alive', 'Bee Gees - Topic', 'Bee Gees', 'Staying Alive') >= 6, "'alive' is not 'live'");
  assert.ok(scoreOfficial('Song (Live at Wembley)', 'Band - Topic', 'Band', 'Song') < scoreOfficial('Song', 'Band - Topic', 'Band', 'Song'));
  assert.equal(pickOfficial({ items: [{ id: { videoId: 'fan' }, snippet: { title: 'Creep cover', channelTitle: 'guy' } }, { id: { videoId: 'good' }, snippet: { title: 'Creep', channelTitle: 'Radiohead - Topic' } }] }, 'Radiohead', 'Creep'), 'good');
  assert.equal(pickOfficial({ items: [{ id: { videoId: 'fan' }, snippet: { title: 'Creep karaoke', channelTitle: 'guy' } }] }, 'Radiohead', 'Creep'), null);
  assert.equal(pickOfficial({ items: [{ id: { videoId: 'amp' }, snippet: { title: 'Simon &amp; Garfunkel - Mrs. Robinson', channelTitle: 'Simon &amp; Garfunkel - Topic' } }] }, 'Simon & Garfunkel', 'Mrs. Robinson'), 'amp', 'HTML entities decoded');
  assert.match(pacificDay(new Date('2026-12-16T07:30:00Z')), /^2026-12-15$/, 'Pacific day, not UTC');
});

function fakeYouTube({ quotaError = false } = {}) {
  const calls = [];
  const fetchFn = async (url, opts) => {
    calls.push({ url, method: opts.method, body: opts.body && JSON.parse(opts.body), auth: opts.headers.Authorization });
    const u = new URL(url), json = o => ({ ok: true, status: 200, text: async () => JSON.stringify(o) });
    if (opts.headers.Authorization !== 'Bearer tok') return { ok: false, status: 401, text: async () => '{"error":"invalid_token"}' };
    if (u.pathname.endsWith('/playlists')) return json({ id: 'PL123' });
    if (u.pathname.endsWith('/search')) {
      if (quotaError) return { ok: false, status: 403, text: async () => '{"error":{"errors":[{"reason":"quotaExceeded"}]}}' };
      const q = u.searchParams.get('q');
      return json({ items: q.includes('Act C') ? [{ id: { videoId: 'x' }, snippet: { title: 'karaoke version', channelTitle: 'someone' } }]
        : [{ id: { videoId: 'v-' + q.length }, snippet: { title: q.split(' ').slice(-2).join(' '), channelTitle: q.split(' ').slice(0, -2).join(' ') + ' - Topic' } }] });
    }
    if (u.pathname.endsWith('/playlistItems')) return json({ id: 'item' });
    return { ok: false, status: 404, text: async () => 'nope' };
  };
  return { calls, fetchFn };
}

test('YouTube export: private playlist, official matches, quota counted, matches cached, sign-in expiry reported', async () => {
  const yt = fakeYouTube();
  const e = await createEngine({ backend: memoryBackend(), http: noNet, demo: true, autostart: false, fetchFn: yt.fetchFn });
  const me = (await e.api('/api/state')).profiles[0].id;
  await assert.rejects(e.api('/api/youtube/client', { method: 'PUT', body: { clientId: 'not a client id' } }), /client ID/);
  await e.api('/api/youtube/client', { method: 'PUT', body: { clientId: '123-abc.apps.googleusercontent.com' } });
  assert.equal((await e.api('/api/state')).youtube.hasClient, true);
  const s = await e.api('/api/session', { method: 'POST', body: { profileIds: [me], mood: 'Any' } });
  for (const it of await e.api(`/api/session/${s.id}/next?count=4`))
    await e.api(`/api/session/${s.id}/vote`, { method: 'POST', body: { key: it.key, profileId: me, vote: 'Love', reactionMs: 900 } });
  const run = await e.api(`/api/session/${s.id}/finish`, { method: 'POST' });
  const est = await e.api(`/api/runs/${run.id}/youtube/estimate`);
  assert.deepEqual([est.songs, est.units, est.searches, est.continuing], [30, 50 + 30 * 50, 30, false]);
  assert.deepEqual(est.left, { units: DailyUnits, searches: DailySearches });
  await assert.rejects(e.api(`/api/runs/${run.id}/youtube`, { method: 'POST', body: { title: 'x', token: 'wrong' } }), /sign-in expired/);
  const res = await e.api(`/api/runs/${run.id}/youtube`, { method: 'POST', body: { title: 'My mix', token: 'tok' } });
  assert.equal(res.playlistUrl, 'https://www.youtube.com/playlist?list=PL123');
  const create = yt.calls.find(c => c.url.includes('/playlists') && c.body?.snippet?.title === 'My mix');
  assert.equal(create.body.status.privacyStatus, 'private');
  const unofficial = run.playlist.filter(p => p.artist.includes('Act C')).length;
  assert.equal(res.notFound.length, unofficial, 'karaoke-only songs are skipped, not added');
  assert.equal(res.added, 30 - unofficial);
  assert.deepEqual(res.quotaUsed, { units: 50 + res.added * 50, searches: 30 }, 'searches have their own bucket (Google, June 2026)');
  assert.equal(res.remaining, 0);
  assert.deepEqual((await e.api('/api/state')).youtube.quotaLeft, { units: DailyUnits - res.quotaUsed.units, searches: DailySearches - 30 }, 'a rejected sign-in costs nothing');
  assert.equal((await e.api(`/api/runs/${run.id}`)).youTubePlaylistUrl, res.playlistUrl);
  // Done: nothing left to finish. Another copy: matches are cached, so no searches.
  assert.equal((await e.api(`/api/runs/${run.id}`)).youTubeLeft, 0);
  const again = await e.api(`/api/runs/${run.id}/youtube/estimate?fresh=1`);
  assert.deepEqual([again.units, again.searches], [50 + 30 * 50, 0]);
  const before = yt.calls.filter(c => c.url.includes('/search')).length;
  await e.api(`/api/runs/${run.id}/youtube`, { method: 'POST', body: { title: 'Again', token: 'tok', fresh: true } });
  assert.equal(yt.calls.filter(c => c.url.includes('/search')).length, before, 'no new searches');
  // The client ID travels with a backup.
  const f = await e.api('/api/backup');
  const other = await createEngine({ backend: memoryBackend(), http: noNet, demo: true, autostart: false });
  await other.api('/api/import', { method: 'POST', body: { files: [{ name: f.name, text: f.text }] } });
  assert.equal((await other.api('/api/state')).youtube.clientId, '123-abc.apps.googleusercontent.com');
});

test('YouTube export: out of searches mid-playlist, stops in order, and finishes the same playlist the next day', async () => {
  const yt = fakeYouTube();
  const e = await createEngine({ backend: memoryBackend(), http: noNet, demo: true, autostart: false, fetchFn: yt.fetchFn });
  const me = (await e.api('/api/state')).profiles[0].id;
  await e.api('/api/youtube/client', { method: 'PUT', body: { clientId: '1.apps.googleusercontent.com' } });
  const s = await e.api('/api/session', { method: 'POST', body: { profileIds: [me], mood: 'Any' } });
  for (const it of await e.api(`/api/session/${s.id}/next?count=2`))
    await e.api(`/api/session/${s.id}/vote`, { method: 'POST', body: { key: it.key, profileId: me, vote: 'Love', reactionMs: 900 } });
  const run = await e.api(`/api/session/${s.id}/finish`, { method: 'POST' });
  e.store.youtube.quota = { day: pacificDay(), used: 0, searches: 90 };   // 10 lookups left today
  const r1 = await e.api(`/api/runs/${run.id}/youtube`, { method: 'POST', body: { title: 'x', token: 'tok' } });
  assert.equal(r1.quotaUsed.searches, 10); assert.equal(r1.remaining, 20);
  assert.equal((await e.api(`/api/runs/${run.id}`)).youTubeLeft, 20);
  const firstTen = yt.calls.filter(c => c.url.includes('/search')).map(c => new URL(c.url).searchParams.get('q'));
  assert.deepEqual(firstTen, run.playlist.slice(0, 10).map(p => `${p.artist} ${p.title}`), 'in playlist order');
  // Same day: refused with a clear message, nothing created.
  await assert.rejects(e.api(`/api/runs/${run.id}/youtube`, { method: 'POST', body: { token: 'tok' } }), /used up.*midnight Pacific/);
  // Next day: the rest goes into the same playlist, no second playlist.
  e.store.youtube.quota = { day: '2000-01-01', used: 0, searches: 0 };
  const r2 = await e.api(`/api/runs/${run.id}/youtube`, { method: 'POST', body: { token: 'tok' } });
  assert.equal(r2.remaining, 0); assert.equal(r2.quotaUsed.searches, 20);
  assert.equal(yt.calls.filter(c => c.url.endsWith('/playlists?part=snippet,status')).length, 1, 'one playlist');
  const items = yt.calls.filter(c => c.url.includes('/playlistItems'));
  assert.ok(items.every(c => c.body.snippet.playlistId === 'PL123'));
  assert.equal(items.length, r1.added + r2.added);
  // The progress survives a backup.
  const f = await e.api('/api/backup');
  assert.ok(JSON.parse(f.text).runs.find(r => r.id === run.id).youTube.playlistId === 'PL123');
});

test('YouTube export: Google saying the quota is gone stops cleanly; a deleted playlist is reported', async () => {
  const yt = fakeYouTube({ quotaError: true });
  const e = await createEngine({ backend: memoryBackend(), http: noNet, demo: true, autostart: false, fetchFn: yt.fetchFn });
  const me = (await e.api('/api/state')).profiles[0].id;
  await e.api('/api/youtube/client', { method: 'PUT', body: { clientId: '1.apps.googleusercontent.com' } });
  const s = await e.api('/api/session', { method: 'POST', body: { profileIds: [me], mood: 'Any' } });
  for (const it of await e.api(`/api/session/${s.id}/next?count=2`))
    await e.api(`/api/session/${s.id}/vote`, { method: 'POST', body: { key: it.key, profileId: me, vote: 'Love', reactionMs: 900 } });
  const run = await e.api(`/api/session/${s.id}/finish`, { method: 'POST' });
  const r = await e.api(`/api/runs/${run.id}/youtube`, { method: 'POST', body: { title: 'x', token: 'tok' } });
  assert.equal(r.added, 0); assert.equal(r.remaining, 30);
  assert.equal((await e.api('/api/state')).youtube.quotaLeft.searches, 0, "Google's answer wins over our count");
  e.store.youtube.quota = { day: pacificDay(), used: 9980, searches: 0 };
  await assert.rejects(e.api(`/api/runs/${run.id}/youtube`, { method: 'POST', body: { token: 'tok' } }), /20 units left/);
  // Deleted on YouTube: the next insert gets a 404.
  const gone = fakeYouTube();
  const e2 = await createEngine({ backend: memoryBackend(), http: noNet, demo: true, autostart: false,
    fetchFn: async (url, o) => url.includes('/playlistItems') ? { ok: false, status: 404, text: async () => 'playlistNotFound' } : gone.fetchFn(url, o) });
  const me2 = (await e2.api('/api/state')).profiles[0].id;
  const s2 = await e2.api('/api/session', { method: 'POST', body: { profileIds: [me2], mood: 'Any' } });
  for (const it of await e2.api(`/api/session/${s2.id}/next?count=2`))
    await e2.api(`/api/session/${s2.id}/vote`, { method: 'POST', body: { key: it.key, profileId: me2, vote: 'Love', reactionMs: 900 } });
  const run2 = await e2.api(`/api/session/${s2.id}/finish`, { method: 'POST' });
  await assert.rejects(e2.api(`/api/runs/${run2.id}/youtube`, { method: 'POST', body: { title: 'x', token: 'tok' } }), /no longer on YouTube/);
  assert.equal((await e2.api(`/api/runs/${run2.id}`)).youTubeLeft, null, 'starts over next time');
});

// ---------- web 2.0: what HookMe has learned ----------
test('taste view: loved and turned-down genres, artists, per-run likes; "another chance" clears a genre', async () => {
  const e = await createEngine({ backend: memoryBackend(), http: noNet, demo: true, autostart: false });
  const me = (await e.api('/api/state')).profiles[0].id;
  const s = await e.api('/api/session', { method: 'POST', body: { profileIds: [me], mood: 'Any' } });
  let pop = 0;
  for (let n = 0; n < s.planned;) {
    const items = await e.api(`/api/session/${s.id}/next?count=4`);
    if (!items.length) break;
    for (const it of items) {
      n++;
      const vote = it.genres.includes('Pop') ? 'Love' : it.genres.includes('Metal') ? 'KillGenre' : 'NotThis';
      if (vote === 'Love') pop++;
      await e.api(`/api/session/${s.id}/vote`, { method: 'POST', body: { key: it.key, profileId: me, vote, reactionMs: 900 } });
    }
  }
  await e.api(`/api/session/${s.id}/finish`, { method: 'POST' });
  const t = await e.api(`/api/taste/${me}`);
  assert.equal(t.runs.length, 1); assert.equal(t.runs[0].likes, pop);
  if (pop > 0) { assert.equal(t.genres[0].name, 'Pop'); assert.equal(t.genres[0].state, 'loved'); assert.ok(t.artists.length > 0); }
  const low = t.genres.find(g => g.state === 'disliked' || g.state === 'killed');
  assert.ok(low, 'something was turned down');
  await e.api(`/api/taste/${me}/forgive`, { method: 'POST', body: { genre: low.id } });
  const after = await e.api(`/api/taste/${me}`);
  assert.ok(!after.genres.some(g => g.id === low.id), 'starts fresh');
  assert.ok(!e.store.model(me).sunk(low.id));
  await assert.rejects(e.api(`/api/taste/nobody`), e2 => e2.status === 404);
});

// ---------- web 2.1: loving a genre stocks it, even when the stock is full ----------
test('a newly loved genre gets clips at once though the stock is already full (user: "set it to Kids, got no kids songs")', async () => {
  const { Prefetcher, ClipCache } = await import('../engine/prefetch.js');
  const { Discovery } = await import('../engine/discovery.js');
  const store = await AppStore.open(memoryBackend());
  store.profiles[0].settings = { ...defaultSettings(), range: 0.65 };
  const genres = [132, 116, 152, 113, 165, 85, 106, 144, 129, 95].map(id => ({ id, name: 'g' + id }));
  const charts = [];
  const cat = {
    genres: async () => genres,
    genreChart: async g => { charts.push(g); return Array.from({ length: 40 }, (_, i) => newTrack({ key: `k${g}-${i}`, title: `S${g} ${i}`, artist: `A${g}-${i}`, artistId: `${g}-${i}`, genres: [g], rank: 1000, previewUrl: 'https://p', explicit: false })); },
    relatedArtists: async () => [], artistTop: async () => [], refresh: async t => t,
  };
  const http = { bytes: async () => ({ status: 200, type: 'audio/mpeg', body: new Uint8Array(100) }) };
  const pf = new Prefetcher(store, new Discovery(cat, store, null, Math.random), new ClipCache(store, http, cat, null), null);
  // Full stock from earlier runs, no Kids (95) in it.
  for (const g of [132, 116, 152, 113, 165, 85, 106, 144])
    for (const t of (await cat.genreChart(g)).slice(0, 12)) { store.tracks.set(t.key, t); await pf.cache.ensure(t, 'US'); }
  const kids = () => pf.readyTracks().filter(t => t.genres.includes(95)).length;
  assert.ok(pf.readyTracks().length >= pf.target());
  store.profiles[0].settings.lovedGenres = [95];
  charts.length = 0;
  assert.ok(kids() < Prefetcher.LovedMin, "precondition: no kids in the full stock");
  await pf.runPass(null);
  assert.ok(kids() >= Prefetcher.LovedMin, `kids clips ready: ${kids()}`);
  assert.deepEqual(charts, [95], 'fetched exactly the loved genre');
  // And the next session's samples include it.
  const { SessionService } = await import('../engine/sessions.js');
  const { PlaylistBuilder } = await import('../engine/playlist.js');
  const ss = new SessionService(store, pf, pf.cache, pf.discovery, new PlaylistBuilder(cat, store));
  const s = ss.start(['me'], 'Any');
  let got = 0;
  for (let i = 0; i < 6; i++) got += (await ss.next(s.run.id, 2, new Map())).filter(x => store.tracks.get(x.key).genres.includes(95)).length;
  assert.ok(got >= 2, `kids samples in the first 12: ${got}`);
});

// ---------- web 2.2: clean lyrics only (default on), blind off by default ----------
test('clean only: defaults on, Deezer flag parsed, unknown songs looked up before playing, explicit never sampled or playlisted', async () => {
  assert.equal(defaultSettings().cleanOnly, true); assert.equal(defaultSettings().blind, false);
  assert.equal(cleanSettings({ cleanOnly: undefined }, ['en']).cleanOnly, true, 'old profiles get it on');
  assert.equal(cleanSettings({ cleanOnly: false }, ['en']).cleanOnly, false);
  const dz = DeezerCatalog.parseTrack({ id: 1, title: 'X', explicit_lyrics: true, artist: { id: 2, name: 'A' } }, [1], 'chart:1', null);
  assert.equal(dz.explicit, true); assert.equal(dz.explicitChecked, true);
  assert.equal(AppleCharts.parse(FEED, 132)[0].explicit, null, 'Apple feed does not say');
  // Apple song → Deezer search says clean; unmatched → Apple search; nobody knows → null.
  const http = fakeHttp(u => u.host === 'itunes.apple.com' ? { results: u.searchParams.get('term').includes('Rude') ? [{ artistName: 'Magic!', trackName: 'Rude Song', trackExplicitness: 'explicit' }] : [] }
    : u.pathname === '/search' ? { data: u.searchParams.get('q').includes('Espresso') ? [{ id: 9, title: 'Espresso', explicit_lyrics: false, artist: { id: 3, name: 'Sabrina Carpenter' } }] : [] } : {});
  const cat = regional(http), it = new ItunesPreviews(http, 0);
  assert.equal(await cat.explicitOf(T('it:1', [1], 'am:1', { artist: 'Sabrina Carpenter', title: 'Espresso', explicit: null }), 'US', it), false);
  assert.equal(await cat.explicitOf(T('it:2', [1], 'am:2', { artist: 'Magic!', title: 'Rude Song', explicit: null }), 'US', it), true);
  assert.equal(await cat.explicitOf(T('it:3', [1], 'am:3', { artist: 'Nobody', title: 'Nothing', explicit: null }), 'US', it), null);

  const e = await createEngine({ backend: memoryBackend(), http: noNet, demo: true, autostart: false });
  const me = (await e.api('/api/state')).profiles[0].id;
  await e.prefetcher.runPass(null);
  const s = await e.api('/api/session', { method: 'POST', body: { profileIds: [me], mood: 'Any' } });
  const served = [];
  for (let n = 0; n < s.planned;) {
    const items = await e.api(`/api/session/${s.id}/next?count=4`);
    if (!items.length) break;
    for (const x of items) { n++; served.push(x.key); await e.api(`/api/session/${s.id}/vote`, { method: 'POST', body: { key: x.key, profileId: me, vote: 'Love', reactionMs: 900 } }); }
  }
  assert.ok(served.every(k => e.store.tracks.get(k).explicit === false), 'no explicit or unrated sample');
  const run = await e.api(`/api/session/${s.id}/finish`, { method: 'POST' });
  assert.ok(run.playlist.every(p => e.store.tracks.get(p.key).explicit === false), 'no explicit song in the playlist');
  assert.ok([...e.store.tracks.values()].some(t => t.explicit === true), 'the demo catalog does have explicit songs');
});

test('clean only: clips cached before the setting existed are rated, not thrown away; explicit ones are dropped', async () => {
  const { Prefetcher, ClipCache } = await import('../engine/prefetch.js');
  const { Discovery } = await import('../engine/discovery.js');
  const store = await AppStore.open(memoryBackend());
  store.profiles[0].settings = defaultSettings();
  const lookups = [];
  const cat = { genres: async () => [{ id: 1, name: 'g' }], genreChart: async () => [], relatedArtists: async () => [], artistTop: async () => [], refresh: async t => t,
    explicitOf: async t => { lookups.push(t.key); return t.title.includes('dirty') ? true : t.title.includes('mystery') ? null : false; } };
  const http = { bytes: async () => ({ status: 200, type: 'audio/mpeg', body: new Uint8Array(100) }) };
  const pf = new Prefetcher(store, new Discovery(cat, store, null, Math.random), new ClipCache(store, http, cat, null), null);
  for (const [i, title] of ['clean song', 'dirty song', 'mystery song', 'clean two'].entries()) {
    const t = newTrack({ key: `old${i}`, title, artist: `A${i}`, artistId: `${i}`, genres: [1], previewUrl: 'https://p' });
    delete t.explicit; delete t.explicitChecked;        // as stored by web 2.1
    store.tracks.set(t.key, t); await pf.cache.ensure(t, 'US');
  }
  assert.equal(pf.readyTracks().length, 0, 'unrated clips are not played');
  await pf.runPass(null);
  assert.deepEqual(lookups.sort(), ['old0', 'old1', 'old2', 'old3']);
  assert.deepEqual(pf.readyTracks().map(t => t.key).sort(), ['old0', 'old3']);
  assert.ok(!store.clips.has('old1') && !store.clips.has('old2'), 'explicit and unratable clips dropped');
  store.profiles[0].settings.cleanOnly = false;
  assert.equal(pf.readyTracks().length, 2, 'turning it off plays everything that is left');
});

// ---------- web 2.4: kid mode ----------
test('kid mode: clean, Kids loved and never hated, short runs, no playoff, deep kids stock', async () => {
  const { KIDS_GENRE } = await import('../engine/model.js');
  const { Prefetcher } = await import('../engine/prefetch.js');
  const k = cleanSettings({ kid: true, cleanOnly: false, blind: true, hatedGenres: [KIDS_GENRE, 152], budgetMinutes: 10, playlistLength: 60 }, ['en']);
  assert.equal(k.cleanOnly, true); assert.equal(k.blind, false);
  assert.ok(k.lovedGenres.includes(KIDS_GENRE)); assert.deepEqual(k.hatedGenres, [152]);
  assert.equal(k.budgetMinutes, 3); assert.equal(k.playlistLength, 20);
  const grown = cleanSettings({ kid: false, cleanOnly: false, budgetMinutes: 10 }, ['en']);
  assert.equal(grown.cleanOnly, false); assert.equal(grown.budgetMinutes, 10); assert.equal(defaultSettings().kid, false);
  assert.equal(Prefetcher.lovedMin(k, KIDS_GENRE), Prefetcher.KidsMin);
  assert.equal(Prefetcher.lovedMin(grown, KIDS_GENRE), Prefetcher.LovedMin);

  const e = await createEngine({ backend: memoryBackend(), http: noNet, demo: true, autostart: false });
  const me = (await e.api('/api/state')).profiles[0].id;
  const saved = await e.api(`/api/profiles/${me}/settings`, { method: 'PUT', body: { ...defaultSettings(), kid: true, budgetMinutes: 12 } });
  assert.equal(saved.settings.budgetMinutes, 3, 'the API applies the same rules');
  const s = await e.api('/api/session', { method: 'POST', body: { profileIds: [me], mood: 'Any' } });
  const items = await e.api(`/api/session/${s.id}/next?count=4`);
  for (const it of items) await e.api(`/api/session/${s.id}/vote`, { method: 'POST', body: { key: it.key, profileId: me, vote: 'Love', reactionMs: 3000 } });
  assert.deepEqual(await e.api(`/api/session/${s.id}/playoff`, { method: 'POST' }), [], 'no playoff for a kid');
  const run = await e.api(`/api/session/${s.id}/finish`, { method: 'POST' });
  assert.ok(run.playlist.length > 0 && run.playlist.length <= 20);
});

// ---------- web 2.5: quick start from artists you like ----------
test('quick start: named artists are searched, fetched with their neighbours, stocked and sampled early', async () => {
  const { Prefetcher, ClipCache } = await import('../engine/prefetch.js');
  const { Discovery } = await import('../engine/discovery.js');
  const { DemoCatalog, withDemoAudio } = await import('../engine/demo.js');
  const { priorFor } = await import('../engine/taste.js');
  const cs = cleanSettings({ seedArtists: [{ id: '129-3', name: 'Jazz Act D' }, { id: '129-3', name: 'dup' }, { id: 'bad id!', name: 'x' }, { id: '1', name: ' ' }] }, ['en']);
  assert.deepEqual(cs.seedArtists, [{ id: '129-3', name: 'Jazz Act D' }], 'validated and deduped');
  const pr = priorFor(cs);
  assert.ok(pr({ genres: [], pop: 0.5, seed: '129-3' }) - pr({ genres: [], pop: 0.5, seed: null }) > 0.29);

  const e = await createEngine({ backend: memoryBackend(), http: noNet, demo: true, autostart: false });
  const hits = await e.api('/api/artists?q=jazz act');
  assert.ok(hits.length > 0 && hits.every(h => /Jazz Act/.test(h.name)));
  assert.deepEqual(await e.api('/api/artists?q=j'), [], 'too short to search');

  const store = await AppStore.open(memoryBackend());
  store.profiles[0].settings = cleanSettings({ ...defaultSettings(), cleanOnly: false, seedArtists: [{ id: '129-3', name: 'Jazz Act D' }] }, ['en']);
  const cat = new DemoCatalog();
  const http = withDemoAudio({ bytes: async () => ({ status: 404 }) });
  const pf = new Prefetcher(store, new Discovery(cat, store, null, Math.random), new ClipCache(store, http, cat, null), null);
  await pf.runPass(null);
  const seedReady = pf.readyTracks().filter(Prefetcher.seedOf(store.profiles[0].settings));
  assert.ok(seedReady.length >= 8, `seed clips ready: ${seedReady.length}`);
  assert.ok(seedReady.some(t => t.artist === 'Jazz Act D') && seedReady.some(t => t.artist !== 'Jazz Act D'), 'the artist and their neighbours');
  const fetched = pf._seeded;
  await pf.runPass(null);
  assert.equal(pf._seeded, fetched, 'not fetched again');
  const { SessionService } = await import('../engine/sessions.js');
  const { PlaylistBuilder } = await import('../engine/playlist.js');
  const ss = new SessionService(store, pf, pf.cache, pf.discovery, new PlaylistBuilder(cat, store));
  const s = ss.start(['me'], 'Any');
  const isSeed = Prefetcher.seedOf(store.profiles[0].settings);
  let got = 0;
  for (let i = 0; i < 6; i++) got += (await ss.next(s.run.id, 2, new Map())).filter(x => isSeed(store.tracks.get(x.key))).length;
  assert.ok(got >= 2, `seed samples in the first 12: ${got}`);   // avg 3.75 over 12 runs vs 0.6 without (web 2.9)
});

// ---------- web 2.6: undo the last vote ----------
test('undo: the last sample\'s votes are taken back exactly (beliefs, kills, hook tuning, timing, hook marks), up to 5 deep', async () => {
  const e = await createEngine({ backend: memoryBackend(), http: noNet, demo: true, autostart: false });
  const me = (await e.api('/api/state')).profiles[0].id;
  const s = await e.api('/api/session', { method: 'POST', body: { profileIds: [me], mood: 'HighBright' } });
  const items = await e.api(`/api/session/${s.id}/next?count=8`);
  const vote = (it, v) => e.api(`/api/session/${s.id}/vote`, { method: 'POST', body: { key: it.key, profileId: me, vote: v, reactionMs: 700, offset: 3, picker: 'v2', features: it.features } });
  await vote(items[0], 'Love'); await vote(items[1], 'NotThis');
  const snap = () => JSON.stringify([e.store.model(me).toJSON(), e.store.profile(me).avgDecisionMs, e.store.hookMarks]);
  const before = snap(), votesBefore = e.store.runs.length;
  const kinds = ['Hooked', 'KillGenre', 'Keep', 'Skip', 'Love'];
  for (let i = 0; i < 5; i++) await vote(items[2 + i], kinds[i]);
  assert.notEqual(snap(), before);
  await assert.rejects(e.api(`/api/session/${s.id}/undo`, { method: 'POST', body: { key: items[2].key } }), /most recent/);
  for (let i = 4; i >= 0; i--) assert.deepEqual(await e.api(`/api/session/${s.id}/undo`, { method: 'POST', body: { key: items[2 + i].key } }), { key: items[2 + i].key, undone: 1 });
  assert.equal(snap(), before, 'model, timing and hook marks exactly as before');
  await assert.rejects(e.api(`/api/session/${s.id}/undo`, { method: 'POST', body: { key: items[1].key } }), /most recent/, 'only 5 deep');
  // Re-vote and finish: the run holds the new votes only.
  await vote(items[2], 'NotThis');
  const run = await e.api(`/api/session/${s.id}/finish`, { method: 'POST' });
  assert.equal(run.votes, 3);
});

// ---------- web 2.7: share a playlist as a link ----------
test('share link: round trip, compact enough for a text message, garbage rejected, seeds from the most-heard artists', async () => {
  const { encodeShare, decodeShare, shareSeeds, SHARE_PREFIX } = await import('../engine/share.js');
  const songs = Array.from({ length: 30 }, (_, i) => ({ artist: `Artist ${i % 7} & Friends`, title: `Song number ${i} (Radio Edit) — “quoted”`, artistId: String(1000 + (i % 7)) }));
  const frag = await encodeShare({ title: 'Tom’s Friday mix', by: 'Tom', mood: 'HighBright', at: '2026-12-15', songs });
  assert.ok(frag.startsWith(SHARE_PREFIX + 'z'));
  assert.ok(frag.length < 1500, `fragment length ${frag.length}`);
  const back = await decodeShare(frag);
  assert.deepEqual(back, { title: 'Tom’s Friday mix', by: 'Tom', mood: 'HighBright', at: '2026-12-15', songs });
  for (const bad of ['', '#p=', '#p=zzzz', '#p=j' + btoa('{"v":2,"s":[]}'), '#p=j' + btoa('not json'), '#p=x123'])
    assert.equal(await decodeShare(bad), null, `rejects ${bad}`);
  const seeds = shareSeeds([...songs, { artist: 'Apple Act', title: 'x', artistId: 'am:55' }], 3);
  assert.equal(seeds.length, 3); assert.deepEqual(seeds[0], { id: '1000', name: 'Artist 0 & Friends' }, 'most songs first');
  assert.deepEqual(cleanSettings({ seedArtists: seeds }, ['en']).seedArtists, seeds, 'valid as seed artists');
});

// ---------- web 2.8: 10 more songs on a finished playlist ----------
test('10 more: appends new songs, keeps the first ones in place, no duplicates, no network', async () => {
  let calls = 0;
  const e = await createEngine({ backend: memoryBackend(), http: noNet, demo: true, autostart: false });
  const me = (await e.api('/api/state')).profiles[0].id;
  const s = await e.api('/api/session', { method: 'POST', body: { profileIds: [me], mood: 'Any' } });
  for (const it of await e.api(`/api/session/${s.id}/next?count=6`))
    await e.api(`/api/session/${s.id}/vote`, { method: 'POST', body: { key: it.key, profileId: me, vote: it.genres.includes('Pop') ? 'Love' : 'NotThis', reactionMs: 900 } });
  const run = await e.api(`/api/session/${s.id}/finish`, { method: 'POST' });
  const orig = e.catalog.artistTop.bind(e.catalog); e.catalog.artistTop = async (...a) => { calls++; return orig(...a); };
  const more = await e.api(`/api/runs/${run.id}/more`, { method: 'POST', body: { count: 10 } });
  assert.equal(more.added, 10); assert.equal(more.playlist.length, run.playlist.length + 10);
  assert.deepEqual(more.playlist.slice(0, run.playlist.length).map(p => p.key), run.playlist.map(p => p.key), 'the first songs stay put');
  const ids = more.playlist.map(p => `${p.artist}|${p.title}`.toLowerCase());
  assert.equal(new Set(ids).size, ids.length, 'no song twice');
  assert.equal(calls, 0, 'no network');
  assert.ok(more.playlist.slice(-10).every(p => typeof p.why === 'string' && p.why.length > 0), 'every new song says why');
  assert.equal((await e.api(`/api/runs/${run.id}`)).playlist.length, run.playlist.length + 10, 'kept');
});

// ---------- web 2.9: decade steering ----------
test('decades: validated, lift the prior, stocked and sampled more than without', async () => {
  const { Prefetcher, ClipCache } = await import('../engine/prefetch.js');
  const { Discovery } = await import('../engine/discovery.js');
  const { DemoCatalog, withDemoAudio } = await import('../engine/demo.js');
  const { priorFor } = await import('../engine/taste.js');
  const { SessionService } = await import('../engine/sessions.js');
  const { PlaylistBuilder } = await import('../engine/playlist.js');
  assert.deepEqual(cleanSettings({ decades: [1980, '1970', 1985, 1900, 1980, 2030] }, ['en']).decades, [1970, 1980]);
  const pr = priorFor(cleanSettings({ decades: [1980] }, ['en']));
  assert.ok(pr({ genres: [], pop: 0.5, year: 1984 }) - pr({ genres: [], pop: 0.5, year: 2004 }) > 0.05);
  const share = async decades => {
    let hit = 0, n = 0;
    for (let r = 0; r < 4; r++) {
      const store = await AppStore.open(memoryBackend());
      store.profiles[0].settings = cleanSettings({ ...defaultSettings(), cleanOnly: false, decades }, ['en']);
      const cat = new DemoCatalog();
      const pf = new Prefetcher(store, new Discovery(cat, store, null, Math.random), new ClipCache(store, withDemoAudio({ bytes: async () => ({ status: 404 }) }), cat, null), null);
      await pf.runPass(null);
      const ss = new SessionService(store, pf, pf.cache, pf.discovery, new PlaylistBuilder(cat, store));
      const s = ss.start(['me'], 'Any');
      for (let i = 0; i < 6; i++) for (const x of await ss.next(s.run.id, 2, new Map())) { n++; if (Math.floor(store.tracks.get(x.key).year / 10) * 10 === 1980) hit++; }
    }
    return hit / n;
  };
  const without = await share([]), withD = await share([1980]);
  console.log(`decades: ${without.toFixed(2)} → ${withD.toFixed(2)}`);
  assert.ok(withD > without && withD >= 0.4 && withD <= 0.6, `about half, not all: 1980s share of the first 12 samples: ${without.toFixed(2)} → ${withD.toFixed(2)}`);
});

test('Wi-Fi only: no background stocking on mobile data, but a session that runs dry still gets enough to play', async () => {
  const { Prefetcher, ClipCache } = await import('../engine/prefetch.js');
  const { Discovery } = await import('../engine/discovery.js');
  const { DemoCatalog, withDemoAudio } = await import('../engine/demo.js');
  assert.equal(Prefetcher.onMobileData({ connection: { type: 'cellular' } }), true);
  assert.equal(Prefetcher.onMobileData({ connection: { type: 'wifi', saveData: true } }), false);
  assert.equal(Prefetcher.onMobileData({ connection: { saveData: true } }), true, 'Data Saver on, type unknown');
  assert.equal(Prefetcher.onMobileData({}), false, "can't tell: download as usual");
  const had = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { value: { connection: { type: 'cellular' } }, configurable: true });
  try {
    const store = await AppStore.open(memoryBackend());
    store.profiles[0].settings = cleanSettings({ ...defaultSettings(), cleanOnly: false, wifiOnly: true }, ['en']);
    const cat = new DemoCatalog();
    const pf = new Prefetcher(store, new Discovery(cat, store, null, Math.random), new ClipCache(store, withDemoAudio({ bytes: async () => ({ status: 404 }) }), cat, null), null);
    await pf.runPass(null);
    assert.equal(pf.readyTracks().length, 0); assert.match(pf.status, /waiting for Wi-Fi/);
    await pf.runPass(8);
    assert.ok(pf.readyTracks().length >= 8, 'just enough to start');
  } finally { if (had) Object.defineProperty(globalThis, 'navigator', had); else delete globalThis.navigator; }
});

// ---------- web 3.0: "More like this" mid-run ----------
test('more like this: the next samples lean towards the song, queued ones go back, its neighbours get stocked', async () => {
  const e = await createEngine({ backend: memoryBackend(), http: noNet, demo: true, autostart: false });
  const me = (await e.api('/api/state')).profiles[0].id;
  await e.api(`/api/profiles/${me}/settings`, { method: 'PUT', body: { ...e.store.profile(me).settings, cleanOnly: false, range: 1 } });
  await e.prefetcher.runPass(null);
  const s = await e.api('/api/session', { method: 'POST', body: { profileIds: [me], mood: 'Any' } });
  const first = await e.api(`/api/session/${s.id}/next?count=4`);
  const a = e.store.tracks.get(first[0].key);
  await e.api(`/api/session/${s.id}/vote`, { method: 'POST', body: { key: a.key, profileId: me, vote: 'Love', reactionMs: 800 } });
  await assert.rejects(e.api(`/api/session/${s.id}/like`, { method: 'POST', body: { key: 'nope' } }), x => x.status === 404);
  const r = await e.api(`/api/session/${s.id}/like`, { method: 'POST', body: { key: a.key, requeue: first.slice(1).map(x => x.key) } });
  assert.equal(r.requeued, 3, 'unplayed samples go back');
  const ss = e.sessions.get(s.id);
  const stocked = await ss.liking;
  assert.ok(stocked >= 4, `neighbours stocked: ${stocked}`);
  assert.ok(ss.likeKeys.every(k => e.store.clips.has(k) && e.prefetcher.protected().has(k)), 'stocked clips are kept for this session');
  const next = [];
  for (let i = 0; i < 3; i++) next.push(...await e.api(`/api/session/${s.id}/next?count=2`));
  const near = next.filter(x => e.store.tracks.get(x.key).genres.some(g => a.genres.includes(g)));
  assert.ok(near.length >= 3, `samples close to the asked-about song in the next 6: ${near.length}`);
  assert.equal(new Set(next.map(x => x.key)).size, 6);
  assert.ok(!next.some(x => x.key === a.key));
  const likePicks = e.store.logs.map(l => JSON.parse(l)).filter(x => x.e === 'pick' && x.run === s.id && x.mode === 'Like');
  assert.ok(likePicks.length >= 3 && likePicks.length <= 6, `Like picks: ${likePicks.length}`);
  assert.equal(ss.anchor.left, 6 - likePicks.length);
  // Undo of the vote that came with it ends the leaning.
  const s2 = await e.api('/api/session', { method: 'POST', body: { profileIds: [me], mood: 'Any' } });
  const [b] = await e.api(`/api/session/${s2.id}/next?count=1`);
  await e.api(`/api/session/${s2.id}/vote`, { method: 'POST', body: { key: b.key, profileId: me, vote: 'Love', reactionMs: 800 } });
  await e.api(`/api/session/${s2.id}/like`, { method: 'POST', body: { key: b.key } });
  await e.api(`/api/session/${s2.id}/undo`, { method: 'POST', body: { key: b.key } });
  assert.equal(e.sessions.get(s2.id).anchor, null);
});

// ---------- web 3.0: diagnostics summary in the app ----------
test('diagnostics summary: like rate, model accuracy, pick modes, timing and problems from the event log', async () => {
  const { summarize, summaryText, auc, modeName } = await import('../engine/diagnostics.js');
  assert.equal(auc([{ p: 0.9, pos: true }, { p: 0.1, pos: false }]), 1);
  assert.equal(auc([{ p: 0.5, pos: true }, { p: 0.5, pos: false }]), 0.5);
  assert.equal(modeName('Focus>Probe'), 'Something new');
  assert.equal(modeName('Guard*'), 'Safe bet');
  const L = [];
  const ev = (e, o) => L.push(JSON.stringify({ t: `2026-12-15T10:${String(L.length).padStart(2, '0')}:00Z`, e, ...o }));
  ev('session_start', { run: 'r1', mood: 'Any', profiles: [{ id: 'me' }] });
  for (let i = 0; i < 12; i++) {
    const p = i % 2 ? 0.8 : 0.2;   // the model is right every time
    ev('pick', { run: 'r1', i, key: 'k' + i, genres: [i < 8 ? 'Pop' : 'Rock'], mode: i < 4 ? 'Probe' : 'Focus', p: [p] });
    ev('vote', { run: 'r1', key: 'k' + i, profile: 'me', vote: i % 2 ? 'Love' : 'NotThis', rt: 800 + i });
  }
  ev('vote', { run: 'r1', key: 'k0', profile: 'me', vote: 'Keep', rt: 700 });   // re-judged after an undo: last word counts
  ev('undo', { run: 'r1', key: 'k0' });
  ev('finish', { run: 'r1' });
  ev('feedback', { run: 'r1', tags: ['Bangers'] });
  ev('client', { kind: 'first', ms: 40 }); ev('client', { kind: 'stall', ms: 900 }); ev('client', { kind: 'error', msg: 'clip failed: x' });
  ev('log', { level: 'Warning', msg: 'Prefetch pass failed: offline' });
  L.push('not json');
  const d = summarize(L);
  assert.equal(d.sessions, 1);
  assert.equal(d.recent[0].judged, 12);
  assert.equal(d.recent[0].liked, 7, 'six Loves plus the re-judged Keep');
  assert.equal(d.recent[0].radio, 8 / 12);
  assert.equal(d.recent[0].undos, 1);
  assert.equal(d.model.n, 12);
  assert.ok(d.model.auc > 0.9);
  assert.deepEqual(d.byMode.map(m => m.mode).sort(), ['Near your taste', 'Something new']);
  assert.equal(d.firstSampleMs, 40);
  assert.equal(d.stalls.n, 1);
  assert.equal(d.problems.length, 2);
  assert.equal(d.bad, 1);
  const text = summaryText(d, '3.0-web');
  assert.ok(text.includes('AUC') && text.includes('Bangers') && text.includes('Prefetch pass failed'));

  // The route: a real demo run shows up.
  const e = await createEngine({ backend: memoryBackend(), http: noNet, demo: true, autostart: false });
  const me = e.store.profiles[0].id;
  assert.equal((await e.api('/api/diagnostics/summary')).sessions, 0);
  const s = await e.api('/api/session', { method: 'POST', body: { profileIds: [me], mood: 'Any' } });
  for (const it of await e.api(`/api/session/${s.id}/next?count=4`)) await e.api(`/api/session/${s.id}/vote`, { method: 'POST', body: { key: it.key, profileId: me, vote: 'Love', reactionMs: 600 } });
  const r = await e.api('/api/diagnostics/summary');
  assert.equal(r.sessions, 1); assert.equal(r.recent[0].liked, 4); assert.equal(r.likeRate, 1);
  assert.ok(typeof r.verdict === 'string' && r.text.startsWith('HookMe diagnostics summary'));
});

// ---------- web 3.0: play on YouTube without saving; auto-export setting ----------
test('YouTube queue: matched songs play as an unsaved queue (no quota); "find the rest" only searches; auto setting persists', async () => {
  const yt = fakeYouTube();
  const backend = memoryBackend();
  const e = await createEngine({ backend, http: noNet, demo: true, autostart: false, fetchFn: yt.fetchFn });
  const me = (await e.api('/api/state')).profiles[0].id;
  const s = await e.api('/api/session', { method: 'POST', body: { profileIds: [me], mood: 'Any' } });
  for (const it of await e.api(`/api/session/${s.id}/next?count=4`))
    await e.api(`/api/session/${s.id}/vote`, { method: 'POST', body: { key: it.key, profileId: me, vote: 'Love', reactionMs: 900 } });
  const run = await e.api(`/api/session/${s.id}/finish`, { method: 'POST' });
  const q0 = await e.api(`/api/runs/${run.id}/youtube/queue`);
  assert.deepEqual([q0.songs, q0.unmatched, q0.url], [0, 30, null], 'nothing matched yet');
  await assert.rejects(e.api(`/api/runs/${run.id}/youtube/match`, { method: 'POST', body: {} }), x => x.status === 401);
  const r = await e.api(`/api/runs/${run.id}/youtube/match`, { method: 'POST', body: { token: 'tok' } });
  const unofficial = run.playlist.filter(p => p.artist.includes('Act C')).length;
  assert.equal(r.looked, 30);
  assert.equal(r.songs, 30 - unofficial);
  assert.equal(r.noOfficial, unofficial);
  assert.equal(r.unmatched, 0);
  assert.ok(r.url.startsWith('https://www.youtube.com/watch_videos?video_ids='));
  assert.equal(r.url.split('=')[1].split(',').length, r.songs);
  assert.ok(!yt.calls.some(c => c.method === 'POST'), 'nothing created or inserted');
  assert.deepEqual(r.left, { units: DailyUnits, searches: DailySearches - 30 });
  // The order follows the playlist; a second lookup is free.
  const n = yt.calls.length;
  await e.api(`/api/runs/${run.id}/youtube/match`, { method: 'POST', body: { token: 'tok' } });
  assert.equal(yt.calls.length, n);
  // Auto-export is a device setting that survives a reload.
  assert.equal((await e.api('/api/state')).youtube.auto, false);
  await e.api('/api/youtube/auto', { method: 'PUT', body: { on: true } });
  await e.store.saveAll();
  const e2 = await createEngine({ backend, http: noNet, demo: true, autostart: false, fetchFn: yt.fetchFn });
  assert.equal((await e2.api('/api/state')).youtube.auto, true);
  assert.equal((await e2.api(`/api/runs/${run.id}/youtube/queue`)).songs, 30 - unofficial, 'matches are kept');
});

// ---------- web 3.0: fingerprint check in the browser ----------
test('fingerprint check: math finds the telling dimensions; the page run downloads, fingerprints, deletes and applies', async () => {
  const { evaluate, weights, trust, seeded, CalibrationService } = await import('../engine/calibration.js');
  const { DefaultParams } = await import('../engine/taste.js');
  const before = DefaultParams.audioVar;
  try {
    assert.equal(trust(0.5), 0.1); assert.ok(Math.abs(trust(0.75) - 0.8) < 1e-9); assert.equal(trust(0.9), 0.8); assert.equal(trust(0.3), 0.1);
    const rng = seeded(7), gauss = () => Math.sqrt(-2 * Math.log(rng() + 1e-12)) * Math.cos(2 * Math.PI * rng());
    // Playlists differ only in dimensions 3 and 17; the rest is noise.
    const synth = signal => Array.from({ length: 12 }, (_, p) => Array.from({ length: 12 }, (_, i) => ({ playlist: 'p' + p, artist: `a${p}-${i}`, genres: [p % 3],
      z: Array.from({ length: 28 }, (_, k) => (signal && (k === 3 || k === 17) ? 2 * Math.sin(p * 1.7 + k) : 0) + gauss()) }))).flat();
    const good = evaluate(synth(true)), none = evaluate(synth(false));
    assert.ok(good.aucWeighted > 0.75 && good.audioTrust >= 0.7, JSON.stringify([good.aucWeighted, good.audioTrust]));
    assert.deepEqual(good.telling.slice(0, 2).sort(), ['loudness', 'timbre 4'], 'dimensions 3 and 17 are the telling ones');
    assert.ok(Math.abs(none.aucWeighted - 0.5) < 0.06 && none.audioTrust < 0.3, JSON.stringify([none.aucWeighted, none.audioTrust]));
    assert.ok(weights(synth(true))[3] > 2 && weights(synth(true))[0] < 1);

    // The service, end to end on the demo catalog; the "page" fingerprints whatever analysis/todo hands out.
    CalibrationService.TickMs = 10;
    const backend = memoryBackend();
    const e = await createEngine({ backend, http: noNet, demo: true, autostart: false });
    assert.throws(() => e.calibration.start({ nav: { connection: { type: 'cellular' } } }), /Wi-Fi/);
    const clipsBefore = e.store.clips.size;
    const v = await e.api('/api/calibration/start', { method: 'POST' });
    assert.equal(v.running, true);
    let posted = 0;
    for (let i = 0; i < 2000 && e.calibration.running; i++) {
      for (const t of await e.api('/api/analysis/todo?count=4')) {
        const tr = e.store.tracks.get(t.key), g = tr.genres[0] ?? 0;
        assert.ok(tr.source.startsWith('calib:') || e.calibration.pending.size === 0, 'its clips are fingerprinted first');
        await e.api('/api/analysis', { method: 'POST', body: { key: t.key, version: 1, vector: Array.from({ length: 28 }, (_, k) => (k === 5 ? g / 10 : 0) + Math.sin(posted * 7.1 + k * 3.3)) } });
        posted++;
      }
      await new Promise(r => setTimeout(r, 5));
    }
    const r = (await e.api('/api/calibration')).result;
    assert.ok(r && r.tracks >= 40, `result: ${JSON.stringify(r && { tracks: r.tracks, status: e.calibration.status })}`);
    assert.ok(r.aucWeighted > 0.7, `demo playlists are one genre each and the fake fingerprint encodes it: ${r.aucWeighted}`);
    assert.equal(e.store.clips.size, clipsBefore, 'every downloaded clip was deleted again');
    assert.equal(DefaultParams.audioVar, r.audioTrust);
    assert.equal(e.store.audioWeights.length, 28);
    assert.ok(e.prefetcher.readyTracks().every(t => !t.source.startsWith('calib:')), 'never sampled');
    await e.store.saveAll();
    DefaultParams.audioVar = before;
    const e2 = await createEngine({ backend, http: noNet, demo: true, autostart: false });
    assert.equal(DefaultParams.audioVar, r.audioTrust, 'applied again on the next start');
    assert.deepEqual((await e2.api('/api/calibration')).result.aucWeighted, r.aucWeighted);
  } finally { DefaultParams.audioVar = before; CalibrationService.TickMs = 1000; }
});

// ---------- web 3.1: group rule (3–5 people; also duos) ----------
test('group rule: mix 0 is the old soft-min; the least-served member leads; a predicted hater vetoes; settings clamp', async () => {
  const { joint, groupJoint, championOf, GroupVeto } = await import('../engine/taste.js');
  const p = [{ mu: 0.6, sd: 0.2 }, { mu: 0.1, sd: 0.3 }, { mu: 0.4, sd: 0.1 }];
  assert.deepEqual(groupJoint(p, { lambda: 0, champion: 1 }), joint(p));
  const j = groupJoint(p, { lambda: 1, champion: 0 });
  assert.equal(j.mu, 0.6); assert.equal(j.vetoed, false);
  assert.ok(groupJoint(p, { lambda: 0.5, champion: 0 }).mu > joint(p).mu, 'leans towards the champion');
  assert.equal(groupJoint([{ mu: 0.9, sd: 0.1 }, { mu: GroupVeto - 0.01, sd: 0.1 }], { lambda: 0.5, champion: 0 }).vetoed, true);
  assert.equal(championOf([3, 1, 1], 0), 1); assert.equal(championOf([3, 1, 1], 2), 2); assert.equal(championOf([0, 0, 0], 4), 1);
  assert.equal(cleanSettings({ groupMix: 7 }, ['en']).groupMix, 1);
  assert.equal(cleanSettings({}, ['en']).groupMix, 0.5);
  // A duo session runs with it and still builds a full playlist.
  const e = await createEngine({ backend: memoryBackend(), http: noNet, demo: true, autostart: false });
  const me = e.store.profiles[0].id, them = (await e.api('/api/profiles', { method: 'POST', body: { name: 'Maya' } })).id;
  const s = await e.api('/api/session', { method: 'POST', body: { profileIds: [me, them], mood: 'Any' } });
  for (let i = 0; i < 4; i++) for (const it of await e.api(`/api/session/${s.id}/next?count=2`)) {
    await e.api(`/api/session/${s.id}/vote`, { method: 'POST', body: { key: it.key, profileId: me, vote: 'Love', reactionMs: 800 } });
    await e.api(`/api/session/${s.id}/vote`, { method: 'POST', body: { key: it.key, profileId: them, vote: i % 2 ? 'Keep' : 'NotThis', reactionMs: 800 } });
  }
  const run = await e.api(`/api/session/${s.id}/finish`, { method: 'POST' });
  assert.equal(run.playlist.length, 30);
});

// ---------- web 3.2: rooms (host engine + member engines, messages passed directly) ----------
test('room: members send taste, host samples for everyone, each phone learns its own votes, guests vanish after', async () => {
  const host = await createEngine({ backend: memoryBackend(), http: noNet, demo: true, autostart: false });
  const mk = async () => createEngine({ backend: memoryBackend(), http: noNet, demo: true, autostart: false });
  const m1 = await mk(), m2 = await mk();
  const H = host.store.profiles[0].id;
  // Member 1 has history: a solo run that loved Jazz (129). Member 2 is new and wants clean lyrics.
  const p1 = m1.store.profiles[0].id;
  await m1.api(`/api/profiles/${p1}/settings`, { method: 'PUT', body: { ...m1.store.profile(p1).settings, cleanOnly: false } });
  const sr = await m1.api('/api/session', { method: 'POST', body: { profileIds: [p1], mood: 'Any' } });
  const heard = [];
  for (let i = 0; i < 5; i++) for (const it of await m1.api(`/api/session/${sr.id}/next?count=2`)) {
    heard.push(it.key);
    await m1.api(`/api/session/${sr.id}/vote`, { method: 'POST', body: { key: it.key, profileId: p1, vote: it.genres.includes('Jazz') ? 'Love' : 'NotThis', reactionMs: 900 } });
  }
  await m1.api(`/api/session/${sr.id}/finish`, { method: 'POST' });
  const t1 = await m1.api(`/api/group/taste/${p1}`);
  assert.equal(t1.obs.length, 10); assert.ok(t1.obs.every(o => o.track.key && o.track.audio !== undefined));
  assert.ok(JSON.stringify(t1).length < 300_000);
  const t2 = await m2.api(`/api/group/taste/${m2.store.profiles[0].id}`);
  assert.equal(t2.obs.length, 0);

  const g1 = await host.api('/api/group/guest', { method: 'POST', body: { id: 'member-one', name: t1.name, obs: t1.obs, clean: t1.clean } });
  const g2 = await host.api('/api/group/guest', { method: 'POST', body: { id: 'member-two', name: 'Maya', obs: t2.obs, clean: true } });
  assert.equal(g1.votes, 10); assert.equal(g2.id, 'guest:member-two');
  await assert.rejects(host.api('/api/group/guest', { method: 'POST', body: { id: 'x', obs: [] } }), /member id/);
  assert.equal((await host.api('/api/state')).profiles.length, 1, 'guests are not listed as this phone\'s people');
  await assert.rejects(host.api('/api/session', { method: 'POST', body: { profileIds: [H, g1.id, g2.id], mood: 'Any' } }), /One or two/);
  const s = await host.api('/api/session', { method: 'POST', body: { profileIds: [H, g1.id, g2.id], mood: 'Any', group: true, clean: true } });
  const runs = {};
  for (const [e, name] of [[m1, 'm1'], [m2, 'm2']]) runs[name] = (await e.api('/api/group/local/start', { method: 'POST', body: { profileId: e.store.profiles[0].id, mood: 'Any', room: 'ABCDEF', names: ['Me', 'Me', 'Maya'] } })).id;
  let n = 0;
  while (n < 12) {
    const items = await host.api(`/api/session/${s.id}/next?count=2`);
    if (!items.length) break;
    for (const it of items) {
      n++;
      assert.ok(it.track && it.track.key === it.key, 'the host sends the track itself');
      assert.ok(!heard.includes(it.key), 'nobody hears what they already judged');
      assert.equal(host.store.tracks.get(it.key).explicit, false, 'clean for everyone when one member asks');
      for (const [e, gid, name] of [[m1, g1.id, 'm1'], [m2, g2.id, 'm2']]) {
        const c = await e.api('/api/group/clip', { method: 'POST', body: { track: it.track } });
        assert.ok((await e.clip(c.clipUrl.slice(5))).bytes.length > 1000);
        const vote = name === 'm1' && it.genres.includes('Jazz') ? 'Love' : 'Keep';
        await e.api('/api/group/local/vote', { method: 'POST', body: { run: runs[name], track: it.track, vote, rt: 800 } });
        await host.api(`/api/session/${s.id}/vote`, { method: 'POST', body: { key: it.key, profileId: gid, vote, reactionMs: 800 } });
      }
      await host.api(`/api/session/${s.id}/vote`, { method: 'POST', body: { key: it.key, profileId: H, vote: 'NotThis', reactionMs: 800 } });
    }
  }
  assert.equal(n, 12);
  await host.api(`/api/session/${s.id}/playoff`, { method: 'POST' });
  const run = await host.api(`/api/session/${s.id}/finish`, { method: 'POST' });
  assert.equal(run.playlist.length, 30);
  assert.deepEqual(run.names, ['Me', 'Me', 'Maya']);
  assert.equal(host.store.guests.size, 0, 'guests are gone after the session');
  assert.ok(!host.store.profiles.some(p => p.guest));
  assert.deepEqual(host.prefetcher.activeProfiles, [H]);
  const wire = await host.api(`/api/runs/${run.id}/wire`);
  const r1 = await m1.api('/api/group/local/finish', { method: 'POST', body: { run: runs.m1, playlist: wire } });
  assert.equal(r1.playlist.length, 30); assert.deepEqual(r1.names, ['Me', 'Me', 'Maya']);
  assert.equal(m1.store.runs.length, 2);
  assert.equal(m1.store.model(p1).seen.size, 22, "the member's own model learned the room's votes");
  assert.equal(host.store.model(H).seen.size, 12, "the host's model has only the host's votes");
  await host.store.saveAll();
  const saved = await host.store.backend.get('profiles');
  assert.equal(saved.length, 1, 'no guest is saved');
  // A two-person room keeps the match history with that friend's device.
  const g = await host.api('/api/group/guest', { method: 'POST', body: { id: 'member-one', name: 'Me', obs: t1.obs } });
  const d = await host.api('/api/session', { method: 'POST', body: { profileIds: [H, g.id], mood: 'Any', group: true } });
  for (const it of await host.api(`/api/session/${d.id}/next?count=4`)) for (const pid of [H, g.id])
    await host.api(`/api/session/${d.id}/vote`, { method: 'POST', body: { key: it.key, profileId: pid, vote: 'Love', reactionMs: 700 } });
  const dr = await host.api(`/api/session/${d.id}/finish`, { method: 'POST' });
  assert.ok(dr.match && dr.match.bothLiked === 4);
  assert.ok(host.store.pairs[[H, g.id].sort().join('|')]?.length === 1);
});

// ---------- web 3.3: sync between your devices ----------
test('sync: two devices share runs and taste; people with the same name become one; nothing echoes; the relay sees only ciphertext', async () => {
  const { SyncCore, memoryBox } = await import('../relay/src/sync.js');
  const { open: openBlob, boxIdOf } = await import('../engine/sync.js');
  const boxes = new Map();
  const fetchFn = async (url, opts = {}) => {
    const u = new URL(url), id = u.pathname.split('/')[2];
    if (!boxes.has(id)) boxes.set(id, new SyncCore(memoryBox()));
    const [status, body] = opts.method === 'POST' ? await boxes.get(id).append(JSON.parse(opts.body)) : await boxes.get(id).list(u.searchParams.get('after'));
    return { ok: status < 300, status, json: async () => body };
  };
  const mk = () => createEngine({ backend: memoryBackend(), http: noNet, demo: true, autostart: false, fetchFn, relay: 'http://relay' });
  const runOn = async (e, pid, n, vote) => {
    const s = await e.api('/api/session', { method: 'POST', body: { profileIds: [pid], mood: 'Any' } });
    for (const it of await e.api(`/api/session/${s.id}/next?count=${n}`)) await e.api(`/api/session/${s.id}/vote`, { method: 'POST', body: { key: it.key, profileId: pid, vote, reactionMs: 900 } });
    return e.api(`/api/session/${s.id}/finish`, { method: 'POST' });
  };
  const pc = await mk(), phone = await mk();
  const mePc = pc.store.profiles[0].id, mePhone = phone.store.profiles[0].id;
  assert.equal(mePc, mePhone, 'the first person has the same id everywhere');
  await phone.api(`/api/profiles/${mePhone}/settings`, { method: 'PUT', body: { ...phone.store.profile(mePhone).settings, sampleSeconds: 6 } });
  const pcRun = await runOn(pc, mePc, 4, 'Love'); await runOn(pc, mePc, 3, 'NotThis');
  const mayaPc = (await pc.api('/api/profiles', { method: 'POST', body: { name: 'Maya' } })).id;
  await runOn(phone, mePhone, 5, 'Keep');
  const mayaPhone = (await phone.api('/api/profiles', { method: 'POST', body: { name: 'maya ' } })).id;
  assert.notEqual(mayaPc, mayaPhone);
  await runOn(phone, mayaPhone, 2, 'Love');
  const sam = (await phone.api('/api/profiles', { method: 'POST', body: { name: 'Sam' } })).id;
  await runOn(phone, sam, 2, 'Keep');

  assert.deepEqual(await pc.api('/api/sync'), { on: false });
  const a = await pc.api('/api/sync/enable', { method: 'POST' });
  assert.equal(a.on, true); assert.equal(a.sent, 2);
  await assert.rejects(phone.api('/api/sync/enable', { method: 'POST', body: { key: 'broken' } }), /broken/);
  const b = await phone.api('/api/sync/enable', { method: 'POST', body: { key: a.key } });
  assert.deepEqual([b.got.runsNew, b.got.people, b.sent], [2, 1, 3], 'phone got the PC runs, merged Maya, sent its three runs');
  assert.ok(phone.store.profiles.some(p => p.id === mayaPc) && !phone.store.profiles.some(p => p.id === mayaPhone), "the phone's Maya now has the PC id");
  assert.ok(phone.store.runs.filter(r => r.profileIds.includes(mayaPc)).length === 1, 'her run moved with her');
  assert.equal(phone.store.profile(mePc).settings.sampleSeconds, 6, 'settings stay per device');
  const c = await pc.api('/api/sync/now', { method: 'POST' });
  assert.deepEqual([c.got.runsNew, c.got.people], [3, 1], 'the PC got the three phone runs and met Sam');
  assert.equal(pc.store.profiles.filter(p => p.name.trim().toLowerCase() === 'maya').length, 1);
  assert.equal(pc.store.runs.length, 5); assert.equal(phone.store.runs.length, 5);
  assert.equal(pc.store.model(mayaPc).loved.size, 2, "Maya's taste is on the PC");
  const votedOn = e => new Set(e.store.runs.flatMap(r => r.votes.filter(v => v.profileId === mePc).map(v => v.trackKey)));
  assert.equal(votedOn(pc).size, votedOn(phone).size); assert.ok(votedOn(pc).size >= 8, 'both devices\' votes on each');
  assert.deepEqual([...pc.store.model(mePc).seen].sort(), [...phone.store.model(mePc).seen].sort());
  assert.deepEqual([...pc.store.model(mePc).loved].sort(), [...phone.store.model(mePc).loved].sort(), 'the same taste on both');
  assert.equal(c.devices, 2);
  // Nothing echoes back and forth.
  assert.equal((await phone.api('/api/sync/now', { method: 'POST' })).sent, 0);
  assert.equal((await pc.api('/api/sync/now', { method: 'POST' })).sent, 0);
  // A change to a run after it was sent goes over too.
  await pc.api(`/api/runs/${pcRun.id}/feedback`, { method: 'POST', body: { tags: ['Bangers'] } });
  assert.equal((await pc.api('/api/sync/now', { method: 'POST' })).sent, 1);
  assert.equal((await phone.api('/api/sync/now', { method: 'POST' })).got.runsUpdated, 1);
  assert.deepEqual(phone.store.runs.find(r => r.id === pcRun.id).feedback.tags, ['Bangers']);
  // The relay holds ciphertext only; the wrong key can't open it.
  const box = boxes.get(await boxIdOf(a.key)), first = box.st.rows[0].blob;
  assert.ok(!Buffer.from(first, 'base64').toString('latin1').includes('Maya'));
  assert.ok((await openBlob(a.key, first)).runs.length === 2);
  await assert.rejects(openBlob('A'.repeat(43), first));
  // It survives a restart, and can be turned off on one device.
  await pc.store.saveAll();
  assert.equal((await pc.api('/api/sync/off', { method: 'POST' })).on, false);
  assert.equal(pc.store.sync, null);
});
