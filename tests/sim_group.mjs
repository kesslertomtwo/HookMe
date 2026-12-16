// Group simulator (web 3.1): which rule picks samples and the playlist for 3–5 people? Port of the lab's SimWorld
// (hidden 8-D style space, 12 styles, noisy 28-number fingerprint, 6 coarse genres) with N listeners whose tastes
// overlap like a friend group's (each likes 2 of the group's 4 styles). Each arrives with 30 solo votes.
// Rules: lambda 0 = consensus (soft-min), 1 = champions (veto + least-served member), between = mix.
// Metrics per session (32 samples, playlist 20):
//   samples: liked share (avg fraction of members who liked a sample), all-liked, worst-served member's like rate
//   playlist: banger rate (member's top 8%), worst-served member's banger rate, hated share (someone's bottom 25%).
// Run: node tests/sim_group.mjs [groups=8] [sessions=3] [sizes=3,5] [lambdas=0,0.5,1]
import { TasteGP, pick, championOf, FeatureStats } from '../engine/taste.js';
import { rank } from '../engine/playlist.js';

const G = +(process.argv[2] ?? 8), SESS = +(process.argv[3] ?? 3);
const SIZES = (process.argv[4] ?? '3,5').split(',').map(Number), LAMBDAS = (process.argv[5] ?? '0,0.5,1').split(',').map(Number);
const LATENT = 8, STYLES = 12, SAMPLES = 32, PLAYLIST = 20, POOL = 400;

function rngOf(seed) { let a = seed >>> 0; return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

function world(seed) {
  const r = rngOf(seed), N = () => Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r());
  const gauss = (d, s) => Array.from({ length: d }, () => s * N());
  const centers = Array.from({ length: STYLES }, () => gauss(LATENT, 2));
  const W = Array.from({ length: 28 }, () => gauss(LATENT, 1));
  const tracks = [], stats = new FeatureStats({ version: 1 });
  for (let a = 0; a < 300; a++) {
    const style = Math.floor(r() * STYLES), ac = centers[style].map(x => x + 0.6 * N()), pop = r();
    for (let i = 0; i < 6; i++) {
      const h = ac.map(x => x + 0.45 * N()), genre = r() < 0.15 ? Math.floor(r() * 6) : style % 6;
      const audio = W.map(w => w.reduce((s, wi, k) => s + wi * h[k], 0) + 0.6 * N());
      stats.add(audio);
      tracks.push({ key: `s${a}-${i}`, h, style, artist: `a${a}`, genres: [genre], pop, audio });
    }
  }
  for (const t of tracks) t.x = { key: t.key, audio: stats.standardize(t.audio), genres: t.genres, artistKey: t.artist, pop: t.pop, year: null, lang: '?', ctx: null, seed: null };
  return { r, N, centers, tracks };
}

function member(w, styles) {
  const likes = styles.map(s => w.centers[s].map(x => x + 0.5 * w.N())), quirk = new Map(), popPref = w.r();
  const u = new Map();
  for (const t of w.tracks) {
    if (!quirk.has(t.artist)) quirk.set(t.artist, 0.2 * w.N());
    const d2 = c => c.reduce((s, x, k) => s + (x - t.h[k]) ** 2, 0);
    u.set(t.key, Math.max(...likes.map(c => Math.exp(-d2(c) / (2 * 2.2 * 2.2)))) + quirk.get(t.artist) - 0.15 * Math.abs(t.pop - popPref));
  }
  const s = [...u.values()].sort((a, b) => a - b), Q = p => s[Math.floor(p * (s.length - 1))];
  const q = { q25: Q(0.25), q50: Q(0.5), q75: Q(0.75), q90: Q(0.9), q97: Q(0.97), banger: Q(0.92) };
  const react = t => { const x = u.get(t.key) + 0.07 * w.N(); return x > q.q97 ? 'Hooked' : x > q.q90 ? 'Love' : x > q.q75 ? 'Keep' : x > q.q50 ? 'NotThis' : w.r() < 0.25 ? 'KillGenre' : 'NotThis'; };
  return { u, q, react, obs: [] };
}
const positive = v => v === 'Love' || v === 'Keep' || v === 'Hooked';
const prior = () => -0.15;
const gpOf = m => TasteGP.fitted(m.obs.slice(-200), prior, 'Any');
const observe = (m, t, v) => m.obs.push({ x: t.x, y: TasteGP.reward(v), noise: 0.12, mood: 'Any' });

const rows = [];
for (const size of SIZES) for (const lambda of LAMBDAS) {
  const acc = Array.from({ length: SESS }, () => ({ share: 0, all: 0, worst: 0, pBang: 0, pWorst: 0, pHate: 0 }));
  for (let g = 1; g <= G; g++) {
    const w = world(1000 + g * 7 + size);                   // the same world and people for every rule
    const pool4 = [...Array(STYLES).keys()].sort(() => w.r() - 0.5).slice(0, 4);
    const people = Array.from({ length: size }, (_, i) => member(w, [pool4[i % 4], pool4[(i + 1 + Math.floor(w.r() * 3)) % 4]]));
    const rr = rngOf(g * 31);   // same draws for every rule (paired comparison)
    const seen = new Set();
    for (const m of people) for (const t of [...w.tracks].sort(() => w.r() - 0.5).slice(0, 30)) observe(m, t, m.react(t));   // solo history
    for (let s = 0; s < SESS; s++) {
      const likes = people.map(() => 0), recent = [];
      let samples = 0, shareSum = 0, allLiked = 0;
      while (samples < SAMPLES) {
        const gps = people.map(gpOf);
        const cands = w.tracks.filter(t => !seen.has(t.key)).sort(() => rr() - 0.5).slice(0, POOL);
        const ctx = { progress: samples / SAMPLES, adventure: 0.35, playlistLength: PLAYLIST, recentPositives: recent, historyCount: 30 + s * SAMPLES,
          recentGenres: [], range: 0.5, rng: rr, group: lambda > 0 ? { lambda, champion: championOf(likes, samples) } : null };
        const { picks } = pick(cands, 2, gps, t => t.x, ctx);
        for (const t of picks) {
          seen.add(t.key); samples++;
          const votes = people.map(m => m.react(t));
          votes.forEach((v, i) => { observe(people[i], t, v); if (positive(v)) likes[i]++; });
          const n = votes.filter(positive).length;
          shareSum += n / size; if (n === size) allLiked++;
          recent.push(n === size);
        }
      }
      // Playlist: from songs not sampled, ranked for the group with the same rule.
      const gps = people.map(gpOf);
      const cands = w.tracks.filter(t => !seen.has(t.key)).sort(() => rr() - 0.5).slice(0, 600).map(t => ({ t, x: t.x }));
      const list = rank(cands, gps, PLAYLIST, lambda > 0 ? { lambda } : null).map(c => c.t);
      const bang = people.map(m => list.filter(t => m.u.get(t.key) >= m.q.banger).length / list.length);
      const a = acc[s];
      a.share += shareSum / samples; a.all += allLiked / samples; a.worst += Math.min(...likes) / samples;
      a.pBang += bang.reduce((x, y) => x + y, 0) / size; a.pWorst += Math.min(...bang);
      a.pHate += list.filter(t => people.some(m => m.u.get(t.key) < m.q.q25)).length / list.length;
    }
  }
  for (const [s, a] of acc.entries()) rows.push({ size, lambda, s: s + 1, ...Object.fromEntries(Object.entries(a).map(([k, v]) => [k, Math.round(100 * v / G)])) });
}
console.log('size λ  s | liked share  all liked  worst member | playlist bangers  worst member  someone hates');
for (const r of rows) console.log(`${r.size}   ${r.lambda.toFixed(1)} ${r.s} | ${String(r.share).padStart(6)}%     ${String(r.all).padStart(5)}%     ${String(r.worst).padStart(5)}%     | ${String(r.pBang).padStart(9)}%       ${String(r.pWorst).padStart(6)}%      ${String(r.pHate).padStart(6)}%`);
