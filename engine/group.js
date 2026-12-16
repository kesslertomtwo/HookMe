// Rooms (web 3.2): 2–5 people converge from anywhere through the relay. The host's engine runs the algorithm with each
// remote member as a *guest*: a temporary profile and taste model built from the votes their phone sent on joining
// (never saved, removed when the session ends). Each member's own engine plays the clips, applies its own votes to its
// own taste model and keeps the run, so a room teaches everyone's solo taste too. Spec: PLAN.md "Room in the app".
import { newTrack, PreferenceModel, defaultSettings, cleanSettings, VOTES, clamp } from './model.js';
import { KNOWN } from './lang.js';

export const GUEST = 'guest:';
export const MAX_OBS = 300;
const ID = /^[A-Za-z0-9_-]{6,40}$/;
const r3 = x => Math.round(x * 1000) / 1000;

/** The track as it travels between phones: enough to fetch, play, filter and model it. */
export const wireTrack = t => ({ key: t.key, title: t.title, artist: t.artist, artistId: t.artistId, album: t.album, isrc: t.isrc, previewUrl: t.previewUrl,
  rank: t.rank, year: t.year, genres: t.genres, source: t.source?.startsWith('calib:') ? '' : t.source, explicit: t.explicit, explicitChecked: t.explicitChecked,
  audio: t.audio ? t.audio.map(r3) : null, audioVersion: t.audioVersion });

/** A track from another phone into this store; an existing copy keeps its data and gains a fingerprint if it lacked one. */
export function mergeTrack(store, w) {
  if (!w || typeof w.key !== 'string' || !w.key || w.key.length > 120) throw Object.assign(new Error('Bad track'), { status: 400 });
  const have = store.tracks.get(w.key);
  if (have) {
    if (have.audio == null && Array.isArray(w.audio) && w.audio.length === 28) { have.audio = w.audio; have.audioVersion = w.audioVersion; }
    if (have.explicit == null && typeof w.explicit === 'boolean') { have.explicit = w.explicit; have.explicitChecked = true; }
    return have;
  }
  const t = newTrack({ ...w, genres: (Array.isArray(w.genres) ? w.genres : []).map(Number).filter(Number.isFinite).slice(0, 8),
    audio: Array.isArray(w.audio) && w.audio.length === 28 && w.audio.every(Number.isFinite) ? w.audio : null,
    source: typeof w.source === 'string' ? w.source.slice(0, 60) : '' });
  store.tracks.set(t.key, t);
  return t;
}

/** Member side: this listener's newest votes (one per song), with tracks, to send to the host on joining. */
export function tasteExport(store, profileId, n = MAX_OBS) {
  const runs = store.runs.filter(r => r.profileIds.includes(profileId)), last = new Map();
  runs.forEach((r, i) => { for (const v of r.votes) if (v.profileId === profileId && v.vote !== 'Skip') last.set(v.trackKey, { v, mood: r.mood, ago: runs.length - i }); });
  return [...last.values()].sort((a, b) => a.ago - b.ago).slice(0, n).map(x => ({ t: store.tracks.get(x.v.trackKey), ...x })).filter(x => x.t)
    .map(x => ({ track: wireTrack(x.t), vote: x.v.vote, rt: x.v.reactionMs, mood: x.mood, ago: x.ago }));
}

export class GroupService {
  constructor(store, cache) { this.store = store; this.cache = cache; this.local = new Map(); store.guestRuns ??= new Map(); store.guests ??= new Set(); }

  // ---------- host ----------
  /** A member's taste arrives: a guest profile + model from their votes. Returns the guest's profile id. */
  addGuest({ id, name, obs, clean }) {
    if (!ID.test(String(id ?? ''))) throw Object.assign(new Error('Bad member id'), { status: 400 });
    const st = this.store, gid = GUEST + id;
    this.removeGuest(gid);
    const list = (Array.isArray(obs) ? obs : []).slice(0, MAX_OBS);
    const byAgo = new Map();
    for (const o of list) {
      if (!VOTES.includes(o?.vote)) continue;
      let t; try { t = mergeTrack(st, o.track); } catch { continue; }
      const ago = clamp(Math.round(+o.ago || 1), 1, 1000);
      if (!byAgo.has(ago)) byAgo.set(ago, { id: `g-${gid}-${ago}`, profileIds: [gid], mood: typeof o.mood === 'string' ? o.mood : 'Any', votes: [], playlist: [], startedAt: '' });
      byAgo.get(ago).votes.push({ trackKey: t.key, profileId: gid, vote: o.vote, reactionMs: clamp(Math.round(+o.rt || 0), 0, 60000), at: '' });
    }
    const runs = [...byAgo].sort((a, b) => b[0] - a[0]).map(x => x[1]);   // oldest first, like store.runs
    const settings = cleanSettings({ ...defaultSettings(), cleanOnly: !!clean }, KNOWN.map(l => l.code));
    st.profiles.push({ id: gid, name: String(name ?? '').trim().slice(0, 40) || 'Friend', settings, avgDecisionMs: 1500, runs: runs.length, guest: true });
    st.guests.add(gid);
    st.guestRuns.set(gid, runs);
    st.models.set(gid, PreferenceModel.rebuild(new PreferenceModel(), gid, runs, st.tracks, settings.sampleSeconds * 1000));
    return { id: gid, votes: runs.reduce((a, r) => a + r.votes.length, 0) };
  }

  removeGuest(gid) {
    const st = this.store;
    st.profiles = st.profiles.filter(p => p.id !== gid);
    st.models.delete(gid); st.guestRuns.delete(gid); st.guests.delete(gid);
  }
  endGuests() { for (const g of [...this.store.guests]) this.removeGuest(g); }

  // ---------- member ----------
  start(profileId, { mood = 'Any', room = null, names = [] } = {}) {
    this.store.profile(profileId);
    const run = { id: 'r' + Array.from(crypto.getRandomValues(new Uint8Array(6)), b => (b % 36).toString(36)).join(''), profileIds: [profileId], mood,
      startedAt: new Date().toISOString(), finishedAt: null, votes: [], playlist: [], youTubePlaylistUrl: null, feedback: null,
      room: { code: room, names: names.slice(0, 5).map(n => String(n).slice(0, 40)) } };
    this.local.set(run.id, run);
    this.store.model(profileId).decay();
    this.store.log('session_start', { run: run.id, mood, room, profiles: [{ id: profileId, name: this.store.profile(profileId).name }] });
    return { id: run.id };
  }
  #run(id) { const r = this.local.get(id); if (!r) throw Object.assign(new Error('Room run not found'), { status: 404 }); return r; }

  vote(runId, track, vote, rt) {
    const run = this.#run(runId), st = this.store, pid = run.profileIds[0];
    if (!VOTES.includes(vote)) throw Object.assign(new Error('Unknown vote'), { status: 400 });
    const t = mergeTrack(st, track), p = st.profile(pid), ms = clamp(Math.round(+rt || 0), 0, 60000);
    if (run.votes.some(v => v.trackKey === t.key)) return null;
    st.model(pid).applyVote(t, vote, ms, p.settings.sampleSeconds * 1000, run.mood);
    run.votes.push({ trackKey: t.key, profileId: pid, vote, reactionMs: ms, at: new Date().toISOString(), play: null });
    st.log('vote', { run: run.id, key: t.key, profile: pid, vote, rt: ms });
    st.saveSoon();
    return null;
  }

  async clip(track, country = 'US') {
    const t = mergeTrack(this.store, track);
    if (!await this.cache.ensure(t, country)) throw Object.assign(new Error('No preview for this song'), { status: 404 });
    return { clipUrl: 'clip:' + t.key };
  }

  finish(runId, playlist, match = null) {
    const run = this.#run(runId), st = this.store;
    run.playlist = (Array.isArray(playlist) ? playlist : []).slice(0, 100).map(i => { try { return { track: mergeTrack(st, i.track), score: +i.score || 0, why: String(i.why ?? '').slice(0, 200) }; } catch { return null; } }).filter(Boolean);
    run.finishedAt = new Date().toISOString();
    if (match && typeof match === 'object') run.room.match = { compatibility: +match.compatibility || 0, bothLiked: +match.bothLiked || 0 };
    st.profile(run.profileIds[0]).runs++;
    st.runs.push(run);
    this.local.delete(runId);
    st.log('finish', { run: run.id, votes: run.votes.length, room: run.room.code, playlist: run.playlist.length });
    for (const v of run.votes) this.cache.remove(v.trackKey);
    return run;
  }
}
