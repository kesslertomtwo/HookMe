// Sync between your own devices (web 3.3, menu item 14). Devices that share a sync key append change batches to a
// sync box on the relay (relay/src/sync.js) and read each other's. Batches are gzipped and encrypted here (AES-GCM);
// the key travels only in the sync link, the box id is a hash of it, so the relay stores bytes it can't read.
// What syncs: people (profiles with the same name become one person when a device joins), finished runs (votes,
// playlists, feedback, YouTube links), the songs they mention (with fingerprints), hook marks, duo history, YouTube
// matches and hook tuning. Taste models are rebuilt from all votes. Settings stay per device (phone and PC differ).
import { normalizeRun } from './backup.js';
import { newTrack, PreferenceModel, cleanSettings, defaultSettings } from './model.js';
import { KNOWN } from './lang.js';
import { AUDIO_VERSION, validAudio } from './store.js';
import { FeatureStats } from './taste.js';

export const SYNC_PREFIX = '#sync=';
const BATCH_RAW = 1_200_000, MAX_BLOB = 950_000;
const enc = new TextEncoder(), dec = new TextDecoder();
const b64u = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), c => c.charCodeAt(0));
const b64 = bytes => { let s = ''; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000)); return btoa(s); };
const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const hex = bytes => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
const r3 = x => Math.round(x * 1000) / 1000;
/** FNV-1a over the JSON: has this run changed since we sent it? */
export const hashOf = o => { let h = 0x811c9dc5; const s = JSON.stringify(o); for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); } return (h >>> 0).toString(36); };

async function pipe(bytes, stream) { return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer()); }
export async function boxIdOf(key) { return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array([...enc.encode('hookme-sync|'), ...unb64u(key)])))).slice(0, 32); }
async function aesKey(key) { return crypto.subtle.importKey('raw', unb64u(key), 'AES-GCM', false, ['encrypt', 'decrypt']); }
export async function seal(key, obj) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await aesKey(key), await pipe(enc.encode(JSON.stringify(obj)), new CompressionStream('gzip'))));
  const out = new Uint8Array(12 + ct.length); out.set(iv); out.set(ct, 12);
  return b64(out);
}
export async function open(key, blob) {
  const all = unb64(blob);
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: all.subarray(0, 12) }, await aesKey(key), all.subarray(12));
  return JSON.parse(dec.decode(await pipe(new Uint8Array(plain), new DecompressionStream('gzip'))));
}

/** Moves one person's id to another everywhere (a device joining sync adopts the other device's id for "Me"). */
export function rekeyProfile(store, from, to) {
  if (from === to) return;
  for (const p of store.profiles) if (p.id === from) p.id = to;
  for (const r of store.runs) { r.profileIds = r.profileIds.map(x => (x === from ? to : x)); for (const v of r.votes) if (v.profileId === from) v.profileId = to; }
  const m = store.models.get(from); if (m) { store.models.delete(from); store.models.set(to, m); }
  for (const list of Object.values(store.hookMarks)) for (const x of list) if (x.profileId === from) x.profileId = to;
  const pairs = {};
  for (const [k, hist] of Object.entries(store.pairs)) {
    const nk = k.split('|').map(x => (x === from ? to : x)).sort().join('|');
    pairs[nk] = [...(pairs[nk] ?? []), ...hist].filter((h, i, a) => a.findIndex(y => y.runId === h.runId) === i);
  }
  store.pairs = pairs;
}

const wire = t => ({ ...t, audio: t.audio ? t.audio.map(r3) : null });

/** Merges one batch from another device. Returns what changed. */
export function applyBatch(store, b, { join = false } = {}) {
  const langs = KNOWN.map(l => l.code), touched = new Set();
  let runsNew = 0, runsUpdated = 0, people = 0;
  const remote = (b.profiles ?? []).filter(p => typeof p?.id === 'string' && typeof p?.name === 'string');
  if (join) {
    // The same person on both devices: adopt the other device's id (runs, votes and models move with it).
    const norm = n => n.trim().toLowerCase();
    for (const rp of remote) {
      if (store.profiles.some(p => p.id === rp.id)) continue;
      const mine = store.profiles.find(p => !p.guest && norm(p.name) === norm(rp.name) && !remote.some(x => x.id === p.id));
      if (mine) { rekeyProfile(store, mine.id, rp.id); touched.add(rp.id); people++; }
    }
  }
  for (const rp of remote) if (!store.profiles.some(p => p.id === rp.id)) {
    store.profiles.push({ id: rp.id, name: rp.name.slice(0, 40), settings: cleanSettings({ ...defaultSettings(), ...(rp.settings ?? {}) }, langs), avgDecisionMs: +rp.avgDecisionMs || 1500, runs: 0 });
    touched.add(rp.id); people++;
  }
  for (const w of b.tracks ?? []) {
    if (!w?.key) continue;
    const t = newTrack(w), mine = store.tracks.get(t.key);
    if (!mine) { store.tracks.set(t.key, t); continue; }
    for (const g of t.genres) if (!mine.genres.includes(g)) mine.genres.push(g);
    if (!(mine.audio && mine.audioVersion === AUDIO_VERSION) && t.audio && t.audioVersion === AUDIO_VERSION) { mine.audio = t.audio; mine.audioVersion = t.audioVersion; }
    if (mine.explicit == null && t.explicit != null) { mine.explicit = t.explicit; mine.explicitChecked = t.explicitChecked; }
  }
  const byId = new Map(store.runs.map(r => [r.id, r])), sent = store.sync?.sent ?? {};
  for (const raw of b.runs ?? []) {
    const r = normalizeRun(raw);
    if (!r) continue;
    if (raw.room) r.room = raw.room; if (raw.names) r.names = raw.names;
    const mine = byId.get(r.id);
    if (!mine) {
      store.runs.push(r); byId.set(r.id, r); runsNew++;
      for (const id of r.profileIds) touched.add(id);
      sent[r.id] = hashOf(r);   // came from there: no need to send it back
      continue;
    }
    const before = hashOf(mine), keyOf = v => `${v.trackKey}|${v.profileId}`, have = new Set(mine.votes.map(keyOf));
    for (const v of r.votes) if (!have.has(keyOf(v))) { mine.votes.push(v); touched.add(v.profileId); }
    if (r.playlist.length > mine.playlist.length) mine.playlist = r.playlist;
    mine.feedback ??= r.feedback; mine.youTubePlaylistUrl ??= r.youTubePlaylistUrl; mine.youTube ??= r.youTube; mine.finishedAt ??= r.finishedAt;
    if (hashOf(mine) !== before) runsUpdated++;
    if (hashOf(mine) === hashOf(r)) sent[r.id] = hashOf(mine);
  }
  if (runsNew) store.runs.sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
  for (const [k, marks] of Object.entries(b.hookMarks ?? {})) {
    const mine = store.hookMarks[k] ??= [];
    for (const m of marks ?? []) if (m?.profileId && !mine.some(x => x.profileId === m.profileId)) mine.push(m);
  }
  for (const [k, hist] of Object.entries(b.pairs ?? {})) {
    const mine = store.pairs[k] ??= [];
    for (const p of hist ?? []) if (p?.runId && !mine.some(x => x.runId === p.runId)) mine.push(p);
    mine.sort((a, c) => Date.parse(a.at) - Date.parse(c.at));
  }
  for (const [k, v] of Object.entries(b.ytMatches ?? {})) if (store.ytMatches[k] == null && typeof v === 'string') store.ytMatches[k] = v;
  const samples = h => Object.values(h?.stats ?? {}).reduce((a, s) => a + (s.samples ?? 0), 0);
  for (const [id, h] of Object.entries(b.hook ?? {})) if (store.profiles.some(p => p.id === id) && samples(h) > samples(store.model(id).hook)) { store.model(id).hook = new PreferenceModel({ hook: h }).hook; }
  // Taste: rebuild the people whose votes changed, from all their votes.
  for (const id of touched) {
    const p = store.profiles.find(x => x.id === id);
    if (!p || p.guest) continue;
    const m = PreferenceModel.rebuild(store.model(id), id, store.runs, store.tracks, (p.settings?.sampleSeconds ?? 4) * 1000);
    for (const r of store.runs) for (const v of r.votes) if (v.profileId === id) m.seen.add(v.trackKey);
    store.models.set(id, m);
    p.runs = store.runs.filter(r => r.profileIds.includes(id)).length;
  }
  if (runsNew) {
    const stats = new FeatureStats({ version: AUDIO_VERSION });
    for (const t of store.tracks.values()) if (t.audioVersion === AUDIO_VERSION && validAudio(t.audio)) stats.add(t.audio);
    if (stats.n >= store.audioStats.n) store.audioStats = stats;
  }
  return { runsNew, runsUpdated, people };
}

/** The batch for some runs: the runs plus everything they mention. */
export function batchOf(store, runs) {
  const keys = new Set(runs.flatMap(r => [...r.votes.map(v => v.trackKey), ...r.playlist.map(i => i.track.key)])), ids = new Set(runs.map(r => r.id));
  const pick = (o, f) => Object.fromEntries(Object.entries(o).filter(f));
  const people = store.profiles.filter(p => !p.guest);
  return {
    v: 1, profiles: people.map(p => ({ id: p.id, name: p.name, settings: p.settings, avgDecisionMs: p.avgDecisionMs })),
    runs: runs.map(r => ({ ...r, playlist: r.playlist.map(i => ({ ...i, track: wire(i.track) })) })),
    tracks: [...keys].map(k => store.tracks.get(k)).filter(Boolean).map(wire),
    hookMarks: pick(store.hookMarks, ([k]) => keys.has(k)),
    pairs: Object.fromEntries(Object.entries(store.pairs).map(([k, h]) => [k, h.filter(x => ids.has(x.runId))]).filter(([, h]) => h.length)),
    ytMatches: pick(store.ytMatches, ([k]) => keys.has(k)),
    hook: Object.fromEntries(people.map(p => [p.id, store.model(p.id).hook])),
  };
}

export class SyncService {
  constructor(store, fetchFn, relay) { this.store = store; this.fetch = fetchFn; this.relay = relay; this.busy = null; }
  get on() { return !!this.store.sync?.key; }
  view() {
    const s = this.store.sync;
    if (!s) return { on: false };
    return { on: true, key: s.key, device: s.device, lastAt: s.lastAt ?? null, lastError: s.lastError ?? null, devices: Object.keys(s.peers ?? {}).length + 1, cursor: s.cursor };
  }

  /** Turns sync on: a new key (first device) or the key from a sync link (joining: profiles with the same name merge). */
  async enable(key = null, relay = null) {
    if (relay) this.relay = relay;
    if (key != null && !/^[A-Za-z0-9_-]{43}$/.test(key)) throw Object.assign(new Error('That sync link is broken. Copy it again from your other device.'), { status: 400 });
    const joining = key != null && key !== this.store.sync?.key;
    key ??= this.store.sync?.key ?? b64u(crypto.getRandomValues(new Uint8Array(32)));
    this.store.sync = { key, id: await boxIdOf(key), device: 'd' + b64u(crypto.getRandomValues(new Uint8Array(9))), cursor: 0, sent: {}, peers: {}, join: joining };
    this.store.log('sync_on', { joining });
    await this.store.saveAll();
    return this.now();
  }
  async disable() { this.store.sync = null; this.store.log('sync_off', {}); await this.store.saveAll(); return { on: false }; }

  /** Pull, then push. One at a time; a second call waits for the first. */
  now() { this.busy ??= this.#run().finally(() => { this.busy = null; }); return this.busy; }

  async #run() {
    const s = this.store.sync;
    if (!s) return { on: false };
    const out = { got: { runsNew: 0, runsUpdated: 0, people: 0 }, sent: 0 };
    try {
      await this.#pull(s, out.got);
      out.sent = await this.#push(s);
      s.lastAt = new Date().toISOString(); s.lastError = null;
    } catch (e) { s.lastError = e.message ?? String(e); }
    if (out.got.runsNew || out.got.runsUpdated || out.got.people) this.store.log('sync', { ...out.got, sent: out.sent });
    await this.store.saveAll();
    return { ...this.view(), ...out };
  }

  async #pull(s, got) {
    for (let page = 0; page < 50; page++) {
      const r = await this.fetch(`${this.relay}/sync/${s.id}?after=${s.cursor}`);
      if (!r.ok) throw new Error(`Sync: the relay answered ${r.status}`);
      const l = await r.json();
      for (const e of l.entries) {
        if (e.device !== s.device) {
          s.peers[e.device] = e.at;
          let b = null;
          try { b = await open(s.key, e.blob); } catch { /* not ours or damaged: skip */ }
          if (b) { const x = applyBatch(this.store, b, { join: s.join }); got.runsNew += x.runsNew; got.runsUpdated += x.runsUpdated; got.people += x.people; }
        }
        s.cursor = e.seq;
      }
      if (!l.more) break;
    }
    s.join = false;
  }

  async #push(s) {
    const st = this.store, todo = st.runs.filter(r => r.finishedAt && s.sent[r.id] !== hashOf(r));
    const people = hashOf(st.profiles.filter(p => !p.guest).map(p => [p.id, p.name]));
    if (!todo.length && s.peopleHash === people) return 0;
    const batches = [];
    let cur = [], size = 0;
    for (const r of todo) {
      const n = JSON.stringify(r).length;
      if (cur.length && size + n > BATCH_RAW) { batches.push(cur); cur = []; size = 0; }
      cur.push(r); size += n;
    }
    batches.push(cur);
    let sent = 0;
    const send = async runs => {
      const blob = await seal(s.key, batchOf(st, runs));
      if (blob.length > MAX_BLOB && runs.length > 1) { const h = Math.ceil(runs.length / 2); await send(runs.slice(0, h)); await send(runs.slice(h)); return; }
      const r = await this.fetch(`${this.relay}/sync/${s.id}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ device: s.device, blob }) });
      if (!r.ok) throw new Error(r.status === 507 ? 'Sync box is full' : `Sync: the relay answered ${r.status}`);
      const { seq } = await r.json();
      if (seq === s.cursor + 1) s.cursor = seq;   // our own entry: nothing to read back
      for (const x of runs) s.sent[x.id] = hashOf(x);
      sent += runs.length;
    };
    for (const b of batches) await send(b);
    s.peopleHash = people;
    return sent;
  }
}
