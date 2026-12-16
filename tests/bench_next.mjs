// Latency of next() with ~300 votes of history (demo). Run: node tests/bench_next.mjs $PWD
const ROOT = process.argv[2];
const { createEngine } = await import(ROOT + '/engine/api.js');
const { memoryBackend } = await import(ROOT + '/engine/store.js');
const noNet = { jsonp: async () => { throw 0; }, json: async () => { throw 0; }, bytes: async () => { throw 0; } };
let s0 = 7; Math.random = () => ((s0 = (Math.imul(s0, 48271) >>> 0) % 2147483647) / 2147483647);
const e = await createEngine({ backend: memoryBackend(), http: noNet, demo: true, autostart: false });
const me = (await e.api('/api/state')).profiles[0];
await e.api(`/api/profiles/${me.id}/settings`, { method: 'PUT', body: { ...me.settings, budgetMinutes: 3 } });
const times = [];
for (let sess = 0; sess < 8; sess++) {
  await e.prefetcher.runPass(null);
  const s = await e.api('/api/session', { method: 'POST', body: { profileIds: [me.id], mood: 'Any' } });
  for (let n = 0; n < s.planned;) {
    const t = performance.now();
    const items = await e.api(`/api/session/${s.id}/next?count=2`);
    if (sess === 7) times.push(performance.now() - t);
    if (!items.length) break;
    for (const it of items) { n++; await e.api(`/api/session/${s.id}/vote`, { method: 'POST', body: { key: it.key, profileId: me.id, vote: Math.random() < 0.4 ? 'Love' : 'NotThis', reactionMs: 1500 } }); }
  }
  await e.api(`/api/session/${s.id}/finish`, { method: 'POST' });
}
times.sort((a, b) => a - b);
console.log(`next(): median ${times[times.length >> 1].toFixed(0)} ms, p90 ${times[Math.floor(times.length * 0.9)].toFixed(0)} ms, max ${times.at(-1).toFixed(0)} ms (${e.store.model(me.id).seen.size} votes in history)`);
