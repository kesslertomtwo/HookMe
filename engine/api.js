// In-browser stand-in for the C# server (Program.cs): the same /api routes, answered by the engine, so the UI
// moves over almost unchanged. createEngine() wires store, catalog, discovery, cache, prefetcher and sessions.
import { KNOWN } from './lang.js';
import { VERSION, defaultSettings, cleanSettings, pairKey, HOOK_NAMES, HookTuning, VOTES, MOODS, clamp, PreferenceModel, GLOBAL, Mood, dislikedGenres, isPositive } from './model.js';
import { AppStore } from './store.js';
import { DeezerCatalog, AppleCharts, RegionalCatalog, ItunesPreviews } from './catalog.js';
import { Discovery, ContextSignals } from './discovery.js';
import { ClipCache, Prefetcher } from './prefetch.js';
import { PlaylistBuilder, amazonCsv, amazonSearchUrl, youTubeSearchUrl } from './playlist.js';
import { SessionService } from './sessions.js';
import { DemoCatalog, withDemoAudio } from './demo.js';
import { exportBackup, importFiles } from './backup.js';
import { YouTubeExporter, Scope as YouTubeScope } from './youtube.js';
import { summarize, summaryText, modelVerdict } from './diagnostics.js';
import { CalibrationService } from './calibration.js';
import { GroupService, tasteExport, wireTrack } from './group.js';
import { SyncService } from './sync.js';

const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });
const uid = () => Array.from(crypto.getRandomValues(new Uint8Array(8)), b => (b % 16).toString(16)).join('');

/**
 * One-time repairs, recorded in store.fixes:
 *  - "notthis-v2" / "kills-v1": rebuild every preference model from the stored votes (new "Not this one" delta;
 *    explicit genre kills tracked separately).
 *  - "world-chart": drop unjudged tracks (and clips) from the retired Apple "World" chart mapping.
 */
export function repair(store) {
  const done = new Set(store.fixes ?? []);
  let changed = false;
  if (!done.has('notthis-v2') || !done.has('kills-v1')) {
    for (const p of store.profiles)
      store.models.set(p.id, PreferenceModel.rebuild(store.model(p.id), p.id, store.runs, store.tracks, p.settings.sampleSeconds * 1000));
    done.add('notthis-v2'); done.add('kills-v1'); changed = true;
  }
  if (!done.has('world-chart')) {
    const judged = new Set(store.runs.flatMap(r => [...r.votes.map(v => v.trackKey), ...r.playlist.map(i => i.track.key)]));
    let n = 0;
    for (const [k, t] of [...store.tracks]) {
      if (!AppleCharts.Retired.includes(t.source) || judged.has(k)) continue;
      store.tracks.delete(k);
      if (store.clips.delete(k)) store.backend.delClip(k).catch(() => {});
      n++;
    }
    store.log('repair', { fix: 'world-chart', removed: n });
    done.add('world-chart'); changed = true;
  }
  store.fixes = [...done];
  if (changed) store.saveSoon(100);
}

export async function createEngine({ backend, http, demo = false, autostart = true, fetchFn = globalThis.fetch?.bind(globalThis), relay = 'https://hookme-relay.kessler-tom-two.workers.dev' }) {
  const store = await AppStore.open(backend);
  await store.loadModels();
  for (const p of store.profiles) { p.settings = cleanSettings(p.settings ?? defaultSettings(), KNOWN.map(l => l.code)); p.avgDecisionMs ??= 1500; p.runs ??= 0; }
  repair(store);
  const transport = demo ? withDemoAudio(http) : http;
  const catalog = demo ? new DemoCatalog() : new RegionalCatalog(new DeezerCatalog(transport), new AppleCharts(transport));
  const signals = new ContextSignals(store, catalog);
  const discovery = new Discovery(catalog, store, signals);
  const cache = new ClipCache(store, transport, catalog, demo ? null : new ItunesPreviews(transport));
  const prefetcher = new Prefetcher(store, discovery, cache, signals);
  const sessions = new SessionService(store, prefetcher, cache, discovery, new PlaylistBuilder(catalog, store));
  const youtube = new YouTubeExporter(store, fetchFn);
  const calibration = new CalibrationService(store, catalog, cache, prefetcher);
  const group = new GroupService(store, cache);
  const sync = new SyncService(store, fetchFn, relay);
  sessions.onGroupEnd = () => group.endGuests();
  prefetcher.activeProfiles = [store.profiles[0].id];
  store.log('app_start', { app: VERSION, demo, ua: globalThis.navigator?.userAgent, storage: backend.kind });
  if (autostart) prefetcher.start();

  const genreNames = async () => new Map((await discovery.genres()).map(g => [g.id, g.name]));
  const findRun = id => { const r = store.runs.find(x => x.id === id); if (!r) throw bad('Run not found', 404); return r; };
  const names = r => r.names ?? r.room?.names ?? r.profileIds.map(id => store.profiles.find(p => p.id === id)?.name ?? id);

  const runView = r => {
    let match = null;
    if (r.profileIds.length === 2) {
      const hist = store.pairs[pairKey(r.profileIds[0], r.profileIds[1])] ?? [], i = hist.findIndex(p => p.runId === r.id);
      if (i >= 0) match = { ...hist[i], previous: i > 0 ? hist[i - 1].compatibility : null, sessions: i + 1, first: hist[0].compatibility };
    }
    return { id: r.id, startedAt: r.startedAt, mood: r.mood, profileIds: r.profileIds, youTubePlaylistUrl: r.youTubePlaylistUrl, votes: r.votes.length,
      youTubeLeft: r.youTube ? r.playlist.length - r.youTube.added.length : null, feedback: r.feedback, names: names(r), match,
      playlist: r.playlist.map(p => ({ key: p.track.key, title: p.track.title, artist: p.track.artist, artistId: p.track.artistId, album: p.track.album, score: p.score, why: p.why,
        amazon: amazonSearchUrl(p.track), youtube: youTubeSearchUrl(p.track) })) };
  };

  const routes = [
    ['GET', /^\/api\/state$/, () => {
      const { count, bytes } = cache.stats();
      return {
        demo, web: true, app: VERSION, local: true, storage: backend.kind, profiles: store.profiles.filter(p => !p.guest),
        hookFinder: Object.fromEntries(store.profiles.map(p => { const h = store.model(p.id).hook; return [p.id, { weights: h.weights,
          stats: Object.fromEntries(Object.entries(h.stats).map(([k, v]) => [k, { samples: v.samples, positives: v.positives, hooked: v.hooked, score: Math.round(HookTuning.score(v) * 1000) / 1000 }])) }]; })),
        cache: { clips: count, mb: Math.round(bytes / 104857.6) / 10, ready: prefetcher.readyTracks().length, target: prefetcher.target(), status: prefetcher.status, error: prefetcher.lastError ?? catalog.lastWarning },
        languages: KNOWN, signals: { playlists: signals.enabled, lastfm: false, artists: Object.keys(store.artistContext).length },
        youtube: { hasClient: !!youtube.clientId, clientId: youtube.clientId, scope: YouTubeScope, quotaLeft: youtube.quotaLeft(), web: true, auto: youtube.auto },
      };
    }],
    ['GET', /^\/api\/genres$/, () => discovery.genres()],
    ['POST', /^\/api\/profiles$/, async b => {
      const name = String(b?.name ?? '').trim();
      if (name.length < 1 || name.length > 40) throw bad('Name must be 1–40 characters');
      const p = { id: uid(), name, settings: defaultSettings(), avgDecisionMs: 1500, runs: 0 };
      store.profiles.push(p);
      await store.saveProfilesNow();   // a new person must survive an immediate reload (not queued behind a big save)
      store.saveSoon(300);
      return p;
    }],
    ['GET', /^\/api\/artists$/, async (_, __, q) => {
      const text = String(q?.get?.('q') ?? '').trim().slice(0, 60);
      return text.length < 2 ? [] : catalog.searchArtists(text, 6);
    }],
    ['PUT', /^\/api\/profiles\/([^/]+)\/settings$/, (b, [id]) => {
      const p = store.profile(id);
      p.settings = cleanSettings(b ?? {}, KNOWN.map(l => l.code));
      store.saveProfilesNow();
      store.saveSoon(300);
      prefetcher.kick();   // restock: new language/genre rules evict clips that no longer qualify
      return p;
    }],
    ['POST', /^\/api\/session$/, b => {
      if (b?.converge) throw bad('Two-phone mode comes back with the relay (stage 3). Use "Two on this device" for now.');
      if (!MOODS.includes(b?.mood ?? 'Any')) throw bad('Unknown mood');
      const s = sessions.start(b?.profileIds ?? [], b?.mood ?? 'Any', Array.isArray(b?.warm) ? b.warm.filter(w => typeof w?.key === 'string') : null, { group: !!b?.group, clean: !!b?.clean });
      if (s.group) prefetcher.activeProfiles = [...s.profileIds];
      const primary = store.profile(s.profileIds[0]);
      return { id: s.run.id, planned: s.planned, sampleSeconds: primary.settings.sampleSeconds, hookWeights: { ...store.model(primary.id).hook.weights },
        compareHookFinders: primary.settings.compareHookFinders, joinCode: null, warm: s.warm };
    }],
    ['POST', /^\/api\/warmup$/, async b => sessions.peek(b?.profileIds ?? [], MOODS.includes(b?.mood) ? b.mood : 'Any', clamp(+(b?.count ?? 2) || 2, 1, 4), await genreNames())],
    ['GET', /^\/api\/session\/([^/]+)\/next$/, async (_, [id], q) => sessions.next(id, clamp(+(q.get('count') ?? 4) || 4, 1, 10), await genreNames())],
    ['POST', /^\/api\/session\/([^/]+)\/vote$/, (v, [id]) => {
      if (!VOTES.includes(v?.vote)) throw bad('Unknown vote');
      const features = v.features ? Object.fromEntries(Object.entries(v.features).filter(([k]) => HOOK_NAMES.includes(k)).map(([k, x]) => [k, clamp(+x || 0, 0, 1)])) : null;
      const picker = ['v1', 'v2', 'crowd', 'cached'].includes(v.picker) ? v.picker : null;
      const offset = typeof v.offset === 'number' && v.offset >= 0 && v.offset < 60 ? v.offset : null;
      sessions.vote(id, v.key, v.profileId, v.vote, clamp(Math.round(+v.reactionMs || 0), 0, 60000), { offset, picker, features, replays: clamp(+v.replays || 0, 0, 20) });
      store.saveSoon();
      return null;
    }],
    ['POST', /^\/api\/session\/([^/]+)\/lost$/, (b, [id]) => { sessions.markLost(id, b.key); return null; }],
    ['GET', /^\/api\/session\/([^/]+)\/now$/, () => { throw bad('Two-phone mode needs the relay (stage 3)', 404); }],
    ['POST', /^\/api\/join$/, () => { throw bad('Joining a friend needs the relay (stage 3)'); }],
    ['GET', /^\/api\/analysis\/todo$/, (_, __, q) => prefetcher.analysisTodo(clamp(+(q.get('count') ?? 4) || 4, 1, 20)).map(t => ({ key: t.key, clipUrl: 'clip:' + t.key }))],
    ['POST', /^\/api\/analysis$/, b => {
      if (b?.version !== 1) throw bad(`Fingerprint version ${b?.version} != 1; reload the page`, 409);
      if (!store.setAudio(b.key, b.vector)) throw bad('Bad fingerprint');
      store.saveSoon(5000);
      return null;
    }],
    ['POST', /^\/api\/clip-offset$/, b => { cache.setOffset(b.key, +b.offset || 0); return null; }],
    // Results screen: hear a playlist song before exporting (downloads its preview if it isn't cached).
    ['POST', /^\/api\/preview\/(.+)$/, async (b, [key]) => {
      const t = store.tracks.get(key);
      if (!t) throw bad('Unknown song', 404);
      if (!await cache.ensure(t, typeof b?.country === 'string' ? b.country : 'US')) throw bad('No preview for this song', 404);
      return { clipUrl: 'clip:' + key, offset: store.clips.get(key)?.bestOffsetSec ?? null };
    }],
    ['POST', /^\/api\/runs\/([^/]+)\/more$/, async (b, [id]) => { const r = await sessions.more(id, clamp(Math.round(+(b?.count ?? 10)) || 10, 1, 50), await genreNames()); return { ...runView(r.run), added: r.added }; }],
    ['POST', /^\/api\/session\/([^/]+)\/like$/, (b, [id]) => sessions.moreLike(id, String(b?.key ?? ''), Array.isArray(b?.requeue) ? b.requeue.filter(k => typeof k === 'string').slice(0, 10) : [])],
    ['POST', /^\/api\/session\/([^/]+)\/undo$/, (b, [id]) => sessions.undo(id, String(b?.key ?? ''))],
    ['POST', /^\/api\/session\/([^/]+)\/playoff$/, async (_, [id]) => {
      const nm = await genreNames();
      return sessions.playoff(id).map(([a, b]) => ({ a: sessions.toDto(a, nm), b: sessions.toDto(b, nm) }));
    }],
    ['GET', /^\/api\/session\/([^/]+)\/building$/, (_, [id]) => sessions.building(id)],
    ['POST', /^\/api\/session\/([^/]+)\/duel$/, (b, [id]) => { sessions.duel(id, b.winner, b.loser); return null; }],
    ['POST', /^\/api\/session\/([^/]+)\/finish$/, async (_, [id]) => runView(await sessions.finish(id, await genreNames()))],
    ['GET', /^\/api\/runs$/, () => [...store.runs].sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt)).slice(0, 50)
      .map(r => ({ id: r.id, startedAt: r.startedAt, mood: r.mood, votes: r.votes.length, tracks: r.playlist.length, youTubePlaylistUrl: r.youTubePlaylistUrl, profileIds: r.profileIds }))],
    ['GET', /^\/api\/runs\/([^/]+)$/, (_, [id]) => runView(findRun(id))],
    ['GET', /^\/api\/runs\/([^/]+)\/amazon\.csv$/, async (_, [id]) => {
      const run = findRun(id);
      // ISRCs make the Amazon import exact; fetch the missing ones once and keep them.
      for (const item of run.playlist) {
        if (item.track.isrc) continue;
        try { const fresh = await catalog.refresh(item.track); if (fresh) item.track = fresh; } catch { /* leave it blank */ }
      }
      store.saveSoon(100);
      const d = new Date(run.startedAt), pad = n => String(n).padStart(2, '0');
      return { file: true, type: 'text/csv', name: `HookMe ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}${pad(d.getMinutes())}.csv`, text: '﻿' + amazonCsv(run.playlist) };
    }],
    ['POST', /^\/api\/runs\/([^/]+)\/feedback$/, (b, [id]) => runView(sessions.feedback(id, b?.tags ?? [], b?.note))],
    ['POST', /^\/api\/clientlog$/, b => { store.log('client', { kind: b?.kind ?? 'error', msg: b?.msg, ms: b?.ms, key: b?.key }); store.saveSoon(); return null; }],
    ['GET', /^\/api\/taste\/([^/]+)$/, async (_, [id]) => {
      store.profile(id);
      const m = store.model(id), names = await genreNames(), disliked = dislikedGenres([m]), hated = store.profile(id).settings.hatedGenres;
      const genres = Object.keys(m.contexts[GLOBAL] ?? {}).filter(f => f.startsWith('g:')).map(f => {
        const g = +f.slice(2), [a, b] = m.blended(Mood.Any, f);
        return { id: g, name: names.get(g) ?? `Genre ${g}`, mean: a / (a + b), evidence: a + b - 2,
          state: hated.includes(g) ? 'never' : m.sunk(g) ? 'killed' : disliked.has(g) ? 'disliked' : a / (a + b) >= 0.6 && a + b - 2 >= 1 ? 'loved' : 'neutral' };
      }).filter(x => x.evidence >= 0.5).sort((x, y) => y.mean - x.mean);
      const artists = m.topArtists(Mood.Any, 12).map(x => ({ name: m.artistNames[x.artistKey] ?? x.artistKey, mean: x.mean }));
      const runs = store.runs.filter(r => r.profileIds.includes(id)).map(r => {
        const mine = r.votes.filter(v => v.profileId === id && v.vote !== 'Skip');
        return { id: r.id, startedAt: r.startedAt, votes: mine.length, likes: mine.filter(v => isPositive(v.vote)).length };
      }).filter(r => r.votes > 0).slice(-20);
      return { name: store.profile(id).name, votes: m.seen.size, genres, artists, runs };
    }],
    ['POST', /^\/api\/taste\/([^/]+)\/forgive$/, (b, [id]) => {
      store.profile(id);
      const g = +b?.genre;
      if (!Number.isInteger(g)) throw bad('Which genre?');
      store.model(id).forgiveGenre(g);
      store.log('forgive', { profile: id, genre: g });
      store.saveSoon(100); prefetcher.kick();
      return null;
    }],
    ['PUT', /^\/api\/youtube\/client$/, b => { youtube.setClientId(b?.clientId); store.saveSoon(100); return { clientId: youtube.clientId }; }],
    ['PUT', /^\/api\/youtube\/auto$/, b => { youtube.setAuto(b?.on); store.saveSoon(100); return { auto: youtube.auto }; }],
    ['GET', /^\/api\/runs\/([^/]+)\/youtube\/queue$/, (_, [id]) => youtube.queue(findRun(id))],
    ['POST', /^\/api\/runs\/([^/]+)\/youtube\/match$/, async (b, [id]) => {
      if (typeof b?.token !== 'string' || !b.token) throw bad('Sign in to YouTube first', 401);
      try { return await youtube.match(findRun(id), b.token); } finally { await store.saveAll(); }
    }],
    ['GET', /^\/api\/runs\/([^/]+)\/youtube\/estimate$/, (_, [id], q) => youtube.estimate(findRun(id), q?.get?.('fresh') === '1')],
    ['POST', /^\/api\/runs\/([^/]+)\/youtube$/, async (b, [id]) => {
      if (typeof b?.token !== 'string' || !b.token) throw bad('Sign in to YouTube first', 401);
      const run = findRun(id), t = String(b.title ?? '').trim();
      const title = (t || `HookMe ${new Date(run.startedAt).toLocaleDateString()}`).slice(0, 150);
      try { return await youtube.export(run, title, b.token, { fresh: !!b.fresh }); }
      finally { await store.saveAll(); }   // matches and quota are kept even if it stops halfway
    }],
    ['GET', /^\/api\/backup$/, async () => {
      await store.saveAll();
      const d = new Date(), pad = n => String(n).padStart(2, '0');
      return { file: true, type: 'application/json', name: `hookme-backup-${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}.json`, text: JSON.stringify(exportBackup(store)) };
    }],
    ['POST', /^\/api\/import$/, async b => {
      if (!Array.isArray(b?.files) || !b.files.length) throw bad('No files');
      const r = importFiles(store, b.files.filter(f => typeof f?.name === 'string' && typeof f?.text === 'string'));
      await store.saveAll();
      prefetcher.kick();
      return r;
    }],
    // Sync between your devices (web 3.3).
    ['GET', /^\/api\/sync$/, () => sync.view()],
    ['POST', /^\/api\/sync\/enable$/, async b => sync.enable(typeof b?.key === 'string' ? b.key : null)],
    ['POST', /^\/api\/sync\/now$/, async () => sync.now()],
    ['POST', /^\/api\/sync\/off$/, async () => sync.disable()],
    // Rooms (web 3.2). Host: guests from members' taste data. Member: its own run, votes and clips.
    ['POST', /^\/api\/group\/guest$/, b => group.addGuest(b ?? {})],
    ['POST', /^\/api\/group\/end$/, () => { group.endGuests(); prefetcher.activeProfiles = [store.profiles[0].id]; return null; }],
    ['GET', /^\/api\/group\/taste\/([^/]+)$/, (_, [id]) => { const p = store.profile(id); return { name: p.name, clean: !!p.settings.cleanOnly, kid: !!p.settings.kid, obs: tasteExport(store, id) }; }],
    ['POST', /^\/api\/group\/local\/start$/, b => group.start(String(b?.profileId ?? ''), { mood: MOODS.includes(b?.mood) ? b.mood : 'Any', room: typeof b?.room === 'string' ? b.room.slice(0, 6) : null, names: Array.isArray(b?.names) ? b.names : [] })],
    ['POST', /^\/api\/group\/local\/vote$/, b => group.vote(String(b?.run ?? ''), b?.track, b?.vote, b?.rt)],
    ['POST', /^\/api\/group\/clip$/, async b => group.clip(b?.track, typeof b?.country === 'string' ? b.country : 'US')],
    ['POST', /^\/api\/group\/local\/finish$/, async b => { const r = group.finish(String(b?.run ?? ''), b?.playlist, b?.match); await store.saveAll(); return runView(r); }],
    ['GET', /^\/api\/runs\/([^/]+)\/wire$/, (_, [id]) => { const r = findRun(id); return r.playlist.map(p => ({ track: wireTrack(p.track), score: p.score, why: p.why })); }],
    ['GET', /^\/api\/diagnostics\/summary$/, () => { const d = summarize(store.logs); return { ...d, verdict: modelVerdict(d.model), text: summaryText(d, VERSION) }; }],
    ['GET', /^\/api\/calibration$/, () => calibration.view()],
    ['POST', /^\/api\/calibration\/start$/, () => calibration.start()],
  ];

  /** api(path, { method, body }) with the same shapes the C# server returned. Errors carry .status. */
  async function api(path, { method = 'GET', body } = {}) {
    const url = new URL(path, 'http://x');
    for (const [m, re, fn] of routes) {
      if (m !== method) continue;
      const hit = url.pathname.match(re);
      if (hit) return fn(body, hit.slice(1).map(decodeURIComponent), url.searchParams);
    }
    throw bad(`No route ${method} ${url.pathname}`, 404);
  }

  /** Clip bytes for "clip:KEY" URLs (playback and fingerprinting). */
  const clip = key => cache.get(key);

  return { api, clip, store, prefetcher, sessions, catalog, cache, calibration, group, sync };
}
