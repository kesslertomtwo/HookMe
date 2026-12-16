// Measures the web 1.2 trace problem on the demo catalog: a listener who likes 2 genres and rejects the rest.
// Reports, per session, the share of samples from genres this listener had already rejected 3+ times
// and don't like ("rejected-genre share") and the like rate. Run: node tests/sim_variety.mjs [sessions] [seeds]
import { createEngine } from '../engine/api.js';
import { memoryBackend } from '../engine/store.js';

const noNet = { jsonp: async () => { throw new Error('offline'); }, json: async () => { throw new Error('offline'); }, bytes: async () => { throw new Error('offline'); } };
const SESSIONS = +(process.argv[2] ?? 3), SEEDS = +(process.argv[3] ?? 12), LIKED = +(process.argv[4] ?? 2);

function rng(seed) { let s = seed >>> 0; return () => ((s = Math.imul(s ^ (s >>> 15), 0x2c1b3c6d) + 0x9e3779b9 >>> 0) / 4294967296); }

const totals = Array.from({ length: SESSIONS }, () => ({ samples: 0, likes: 0, rejectedGenre: 0, genres: 0 }));
for (let seed = 1; seed <= SEEDS; seed++) {
  const r = rng(seed); Math.random = r;
  const e = await createEngine({ backend: memoryBackend(), http: noNet, demo: true, autostart: false });
  const me = (await e.api('/api/state')).profiles[0];
  await e.api(`/api/profiles/${me.id}/settings`, { method: 'PUT', body: { ...me.settings, budgetMinutes: 3, range: 0.65, adventure: 0.2 } });
  const all = (await e.api('/api/genres')).map(g => g.name);
  const liked = new Set(); for (let i = 0; liked.size < LIKED; i++) liked.add(all[(seed * 3 + i * 7) % all.length]);
  const rejects = new Map();
  await e.prefetcher.runPass(null);                     // background stocking, as on the phone before Start
  for (let sess = 0; sess < SESSIONS; sess++) {
    const s = await e.api('/api/session', { method: 'POST', body: { profileIds: [me.id], mood: 'Any' } });
    const seen = new Set();
    for (let n = 0; n < s.planned;) {
      const items = await e.api(`/api/session/${s.id}/next?count=2`);
      if (!items.length) break;
      for (const it of items) {
        n++;
        const g = it.genres[0], t = totals[sess];
        seen.add(g); t.samples++;
        if (!liked.has(g) && (rejects.get(g) ?? 0) >= 3) t.rejectedGenre++;   // a genre they don't like and have turned down 3+ times
        const like = liked.has(g) && r() < 0.7;
        if (like) t.likes++; else rejects.set(g, (rejects.get(g) ?? 0) + 1);
        await e.api(`/api/session/${s.id}/vote`, { method: 'POST', body: { key: it.key, profileId: me.id, vote: like ? 'Love' : 'NotThis', reactionMs: 1500 } });
      }
      await e.prefetcher.idle?.();
    }
    totals[sess].genres += seen.size;
    await e.api(`/api/session/${s.id}/finish`, { method: 'POST' });
    await e.prefetcher.runPass(null);                   // restock between sessions
  }
}
for (const [i, t] of totals.entries())
  console.log(`session ${i + 1}: rejected-genre share ${(100 * t.rejectedGenre / t.samples).toFixed(0)}%, like rate ${(100 * t.likes / t.samples).toFixed(0)}%, genres heard ${(t.genres / SEEDS).toFixed(1)}`);
