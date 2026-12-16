// Moving your data between devices: a backup file of this browser's data, and import of a backup or of the PC app's
// own JSON files (%LOCALAPPDATA%\HookMe: profiles.json, runs.json, tracks.json, model-*.json, hook-marks.json, ...).
// Import merges. Preference models are then rebuilt from all votes with the current rules, so old files can't carry
// old vote meanings (the C# "not this one = genre is fine" delta) back in.
import { newTrack, PreferenceModel, cleanSettings, defaultSettings, VOTES, MOODS } from './model.js';
import { KNOWN } from './lang.js';
import { AUDIO_VERSION, validAudio } from './store.js';
import { FeatureStats } from './taste.js';

export const FORMAT = 'hookme-backup', FORMAT_VERSION = 1;

/** Everything except clip audio (re-downloadable) and the event log. */
export function exportBackup(store) {
  return {
    format: FORMAT, version: FORMAT_VERSION, exportedAt: new Date().toISOString(),
    profiles: store.profiles, runs: store.runs, tracks: [...store.tracks.values()], hookMarks: store.hookMarks, pairs: store.pairs,
    artistContext: store.artistContext, youtube: { clientId: store.youtube?.clientId ?? null }, ytMatches: store.ytMatches,
    hook: Object.fromEntries(store.profiles.map(p => [p.id, store.model(p.id).hook])),
  };
}

const parse = text => { try { return JSON.parse(text.replace(/^﻿/, '')); } catch { return undefined; } };

/** C# RunRecord / web run → web run. */
export function normalizeRun(r) { return run(r); }
function run(r) {
  if (!r || typeof r.id !== 'string' || !Array.isArray(r.profileIds)) return null;
  const votes = (r.votes ?? []).filter(v => v && typeof v.trackKey === 'string' && VOTES.includes(v.vote))
    .map(v => ({ trackKey: v.trackKey, profileId: v.profileId, vote: v.vote, reactionMs: +v.reactionMs || 0, at: v.at ?? r.startedAt, play: v.play ?? null }));
  return { id: r.id, profileIds: r.profileIds, mood: MOODS.includes(r.mood) ? r.mood : 'Any', startedAt: r.startedAt ?? new Date(0).toISOString(),
    finishedAt: r.finishedAt ?? null, votes, playlist: (r.playlist ?? []).filter(i => i?.track?.key).map(i => ({ track: newTrack(i.track), score: +i.score || 0, why: i.why ?? '' })),
    youTubePlaylistUrl: r.youTubePlaylistUrl ?? null, feedback: r.feedback ?? null,
    youTube: r.youTube?.playlistId ? { playlistId: String(r.youTube.playlistId), added: (r.youTube.added ?? []).filter(k => typeof k === 'string') } : null };
}

/**
 * files: [{ name, text }]. Returns a summary. Throws if nothing in the files was recognised.
 */
export function importFiles(store, files) {
  const got = { profiles: [], runs: [], tracks: [], hookMarks: {}, pairs: {}, artistContext: {}, hook: {} };
  const unknown = [];
  for (const { name, text } of files) {
    const j = parse(text), base = name.replace(/^.*[\\/]/, '').toLowerCase();
    if (j === undefined) { unknown.push(name); continue; }
    if (j?.format === FORMAT) {
      if (j.youtube?.clientId && !store.youtube?.clientId) { store.youtube = { ...(store.youtube ?? {}), clientId: j.youtube.clientId }; got.youtubeClient = true; }
      for (const [k, v] of Object.entries(j.ytMatches ?? {})) if (!(k in store.ytMatches)) store.ytMatches[k] = v;
      for (const k of ['profiles', 'runs', 'tracks']) got[k].push(...(j[k] ?? []));
      for (const k of ['hookMarks', 'pairs', 'artistContext', 'hook']) Object.assign(got[k], j[k] ?? {});
    } else if (base === 'profiles.json' && Array.isArray(j)) got.profiles.push(...j);
    else if (base === 'runs.json' && Array.isArray(j)) got.runs.push(...j);
    else if (base === 'tracks.json' && j && typeof j === 'object') got.tracks.push(...Object.values(j));
    else if (base === 'hook-marks.json') Object.assign(got.hookMarks, j);
    else if (base === 'yt-matches.json') { for (const [k, v] of Object.entries(j ?? {})) if (!(k in store.ytMatches)) store.ytMatches[k] = v; }
    else if (base === 'pairs.json') Object.assign(got.pairs, j);
    else if (base === 'artist-context.json') Object.assign(got.artistContext, j);
    else if (/^model-.+\.json$/.test(base) && j?.hook) got.hook[base.slice(6, -5)] = j.hook;   // C# model: keep hook tuning; beliefs are rebuilt
    else unknown.push(name);
  }
  const before = { runs: store.runs.length, tracks: store.tracks.size, profiles: store.profiles.length };
  const langs = KNOWN.map(l => l.code);

  for (const p of got.profiles) {
    if (!p?.id || !p?.name) continue;
    const mine = store.profiles.find(x => x.id === p.id);
    if (mine) { mine.runs = Math.max(mine.runs ?? 0, p.runs ?? 0); continue; }   // keep this device's settings
    store.profiles.push({ id: p.id, name: String(p.name).slice(0, 40), settings: cleanSettings(p.settings ?? defaultSettings(), langs), avgDecisionMs: +p.avgDecisionMs || 1500, runs: p.runs ?? 0 });
  }
  for (const t of got.tracks) {
    if (!t?.key) continue;
    const mine = store.tracks.get(t.key), fresh = newTrack(t);
    if (!mine) { store.tracks.set(t.key, fresh); continue; }
    for (const g of fresh.genres) if (!mine.genres.includes(g)) mine.genres.push(g);
    mine.isrc ??= fresh.isrc; mine.year ??= fresh.year;
    if (!(mine.audio && mine.audioVersion === AUDIO_VERSION) && fresh.audio && fresh.audioVersion === AUDIO_VERSION) { mine.audio = fresh.audio; mine.audioVersion = fresh.audioVersion; }
  }
  const have = new Set(store.runs.map(r => r.id));
  let added = 0, votes = 0;
  for (const raw of got.runs) {
    const r = run(raw);
    if (!r || have.has(r.id)) continue;
    // Votes on songs this file doesn't describe can't teach anything; the playlists still describe theirs.
    for (const i of r.playlist) if (!store.tracks.has(i.track.key)) store.tracks.set(i.track.key, i.track);
    store.runs.push(r); have.add(r.id); added++; votes += r.votes.length;
    for (const id of r.profileIds) if (!store.profiles.some(p => p.id === id)) store.profiles.push({ id, name: id, settings: defaultSettings(), avgDecisionMs: 1500, runs: 0 });
  }
  store.runs.sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
  for (const [k, marks] of Object.entries(got.hookMarks)) {
    const mine = store.hookMarks[k] ??= [];
    for (const m of marks ?? []) if (m?.profileId && !mine.some(x => x.profileId === m.profileId)) mine.push({ profileId: m.profileId, offsetSec: +m.offsetSec || 0, at: m.at });
  }
  for (const [k, hist] of Object.entries(got.pairs)) {
    const mine = store.pairs[k] ??= [];
    for (const p of hist ?? []) if (p?.runId && !mine.some(x => x.runId === p.runId)) mine.push(p);
    mine.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  }
  for (const [k, c] of Object.entries(got.artistContext)) {
    const mine = store.artistContext[k];
    if (c?.f && (!mine || Date.parse(c.fetched) > Date.parse(mine.fetched))) store.artistContext[k] = c;
  }
  const samples = h => Object.values(h?.stats ?? {}).reduce((a, s) => a + (s.samples ?? 0), 0);
  const betterHook = Object.entries(got.hook).some(([id, h]) => samples(h) > samples(store.model(id).hook));
  if (!added && store.tracks.size === before.tracks && store.profiles.length === before.profiles && !betterHook && !got.youtubeClient)
    throw Object.assign(new Error(unknown.length === files.length ? `Nothing HookMe could use in ${unknown.join(', ')}` : 'Nothing new in these files: this device already has it all'), { status: 400 });

  // Rebuild beliefs from all votes (current rules); keep the hook tuning that has seen more samples.
  for (const p of store.profiles) {
    const m = store.model(p.id), imported = got.hook[p.id];
    const rebuilt = PreferenceModel.rebuild(m, p.id, store.runs, store.tracks, (p.settings?.sampleSeconds ?? 4) * 1000);
    if (imported && samples(imported) > samples(m.hook)) rebuilt.hook = new PreferenceModel({ hook: imported }).hook;
    for (const r of store.runs) for (const v of r.votes) if (v.profileId === p.id) rebuilt.seen.add(v.trackKey);
    store.models.set(p.id, rebuilt);
  }
  // Fingerprint statistics over everything we now know.
  const stats = new FeatureStats({ version: AUDIO_VERSION });
  for (const t of store.tracks.values()) if (t.audioVersion === AUDIO_VERSION && validAudio(t.audio)) stats.add(t.audio);
  if (stats.n >= store.audioStats.n) store.audioStats = stats;
  store.log('import', { runs: added, votes, tracks: store.tracks.size - before.tracks, profiles: store.profiles.length - before.profiles, skipped: unknown });
  return { runs: added, votes, tracks: store.tracks.size - before.tracks, profiles: store.profiles.length - before.profiles, skipped: unknown };
}
