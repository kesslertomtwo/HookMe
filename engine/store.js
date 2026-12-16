// Persistent state: port of Store.cs (AppStore). The C# app writes JSON files; here each "file" is one IndexedDB
// record in the "kv" store, and clip audio lives as bytes in the "clips" store. A memory backend serves the tests.
import { PreferenceModel } from './model.js';
import { FeatureStats } from './taste.js';

export const AUDIO_VERSION = 1, AUDIO_LENGTH = 28;
export const validAudio = v => Array.isArray(v) && v.length === AUDIO_LENGTH && v.every(Number.isFinite);

export function memoryBackend() {
  const kv = new Map(), clips = new Map();
  return {
    kind: 'memory',
    async get(name) { return kv.has(name) ? structuredClone(kv.get(name)) : undefined; },
    async put(name, value) { kv.set(name, structuredClone(value)); },
    async del(name) { kv.delete(name); },
    async putClip(key, bytes, type) { clips.set(key, { bytes, type }); },
    async getClip(key) { return clips.get(key) ?? null; },
    async delClip(key) { clips.delete(key); },
    async clipKeys() { return [...clips.keys()]; },
    _kv: kv, _clips: clips,
  };
}

export function idbBackend(dbName = 'hookme') {
  const open = new Promise((res, rej) => {
    const r = indexedDB.open(dbName, 1);
    r.onupgradeneeded = () => { r.result.createObjectStore('kv'); r.result.createObjectStore('clips'); };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  const tx = async (store, mode, fn) => {
    const db = await open;
    return new Promise((res, rej) => {
      const t = db.transaction(store, mode), req = fn(t.objectStore(store));
      t.oncomplete = () => res(req?.result);
      t.onerror = () => rej(t.error);
      t.onabort = () => rej(t.error ?? new Error('IndexedDB transaction aborted'));
    });
  };
  return {
    kind: 'indexeddb',
    get: name => tx('kv', 'readonly', s => s.get(name)),
    put: (name, value) => tx('kv', 'readwrite', s => s.put(value, name)),
    del: name => tx('kv', 'readwrite', s => s.delete(name)),
    putClip: (key, bytes, type) => tx('clips', 'readwrite', s => s.put({ bytes, type }, key)),
    getClip: async key => (await tx('clips', 'readonly', s => s.get(key))) ?? null,
    delClip: key => tx('clips', 'readwrite', s => s.delete(key)),
    clipKeys: () => tx('clips', 'readonly', s => s.getAllKeys()),
  };
}

const NAMES = ['profiles', 'tracks', 'clips', 'runs', 'ytMatches', 'hookMarks', 'pairs', 'artistContext', 'audioStats', 'audioWeights', 'genres', 'logs', 'fixes', 'youtube', 'calibration', 'sync'];

export class AppStore {
  constructor(backend) { this.backend = backend; this.models = new Map(); this.saving = Promise.resolve(); }

  static async open(backend) {
    const s = new AppStore(backend), v = {};
    for (const n of NAMES) v[n] = await backend.get(n);
    s.profiles = v.profiles ?? [];
    if (s.profiles.length === 0) s.profiles.push({ id: 'me', name: 'Me', settings: null, avgDecisionMs: 1500, runs: 0 });
    s.tracks = new Map((v.tracks ?? []).map(t => [t.key, t]));
    s.clips = new Map((v.clips ?? []).map(c => [c.trackKey, c]));
    s.runs = v.runs ?? [];
    s.ytMatches = v.ytMatches ?? {};
    s.hookMarks = v.hookMarks ?? {};
    s.pairs = v.pairs ?? {};
    s.artistContext = v.artistContext ?? {};
    s.audioStats = new FeatureStats(v.audioStats?.version === AUDIO_VERSION ? v.audioStats : { version: AUDIO_VERSION });
    s.audioWeights = v.audioWeights ?? null;
    s.genres = v.genres ?? [];
    s.logs = v.logs ?? [];
    s.fixes = v.fixes ?? [];
    s.calibration = v.calibration ?? null;
    s.sync = v.sync ?? null;   // sync between devices (web 3.3): key, box id, cursor, what was sent
    s.guests = new Set(); s.guestRuns = new Map();   // room members on the host (web 3.2): never saved   // fingerprint check result (web 3.0)
    s.youtube = v.youtube ?? {};   // { clientId, quota: { day, used } }
    // Clip records whose bytes are gone (storage cleared by the browser) would serve nothing: drop them.
    const have = new Set(await backend.clipKeys());
    for (const k of [...s.clips.keys()]) if (!have.has(k)) s.clips.delete(k);
    return s;
  }

  model(profileId) {
    let m = this.models.get(profileId);
    if (!m) { m = new PreferenceModel(); this.models.set(profileId, m); }   // a profile created since boot
    return m;
  }
  /** Models are loaded once at boot, so model() can stay synchronous. */
  async loadModels() {
    for (const p of this.profiles) {
      const o = await this.backend.get(`model-${p.id}`);
      this.models.set(p.id, new PreferenceModel(o ?? {}));
    }
  }

  profile(id) {
    const p = this.profiles.find(x => x.id === id);
    if (!p) throw Object.assign(new Error(`Unknown profile '${id}'`), { status: 404 });
    return p;
  }

  /** Stores a fingerprint for a track (once per track and version) and updates the running statistics. */
  setAudio(key, v) {
    const t = this.tracks.get(key);
    if (!validAudio(v) || !t) return false;
    const first = t.audio == null || t.audioVersion !== AUDIO_VERSION;
    t.audio = v; t.audioVersion = AUDIO_VERSION;
    if (first) this.audioStats.add(v);
    return true;
  }

  log(kind, data) {
    this.logs.push(JSON.stringify({ t: new Date().toISOString(), e: kind, ...data }));
    if (this.logs.length > 6000) this.logs.splice(0, this.logs.length - 5000);
  }

  /** Writes everything; serialized so two saves never interleave. */
  saveAll() {
    const snapshot = {
      profiles: this.profiles.filter(p => !p.guest), tracks: [...this.tracks.values()], clips: [...this.clips.values()], runs: this.runs,
      ytMatches: this.ytMatches, hookMarks: this.hookMarks, pairs: this.pairs, artistContext: this.artistContext,
      audioStats: { version: this.audioStats.version, n: this.audioStats.n, mean: this.audioStats.mean, m2: this.audioStats.m2 },
      audioWeights: this.audioWeights, genres: this.genres, logs: this.logs, fixes: this.fixes, youtube: this.youtube, calibration: this.calibration, sync: this.sync,
    };
    const models = [...this.models].filter(([id]) => !this.guests?.has(id)).map(([id, m]) => [`model-${id}`, m.toJSON()]);
    this.saving = this.saving.then(async () => {
      for (const [k, v] of Object.entries(snapshot)) await this.backend.put(k, v);
      for (const [k, v] of models) await this.backend.put(k, v);
    }).catch(e => console.error('save failed', e));
    return this.saving;
  }

  /**
   * Profiles and settings at once, not queued behind a full save (which can take seconds while a big stock of songs
   * is written): a setting changed just before closing the app must not be lost. An older full save still queued
   * holds the live objects, so it can't write older settings back.
   */
  saveProfilesNow() { return this.backend.put('profiles', this.profiles.filter(p => !p.guest)).catch(e => console.error('save failed', e)); }

  saveSoon(ms = 1500) {
    clearTimeout(this._timer);
    this._timer = setTimeout(() => this.saveAll(), ms);
  }
}
