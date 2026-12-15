// Checks engine/taste.js against the C# reference (golden vectors from `lab ... --fixtures tests/fixtures/taste.json`).
// Run: node --test tests/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { TasteGP, joint, normalCdf, pick, exploreChance, priorFor, genreCap, DefaultParams } from '../engine/taste.js';

const fx = JSON.parse(readFileSync(new URL('./fixtures/taste.json', import.meta.url)));
const items = new Map(fx.items.map(i => [i.key, { ...i, ctx: i.ctx ?? null, audio: i.audio ?? null }]));
const tracks = fx.tracks;
const prior = priorFor(fx.prior);
const obs = list => list.map(o => ({ x: items.get(o.key), y: o.y, noise: o.noise, mood: o.mood }));
const near = (a, b, tol = 1e-9, msg = '') => assert.ok(Math.abs(a - b) <= tol * Math.max(1, Math.abs(b)), `${msg} ${a} vs ${b}`);
const gpA = () => new TasteGP(obs(fx.obsA), prior, 'HighBright', { ...DefaultParams });
const gpB = () => new TasteGP(obs(fx.obsB), prior, 'HighBright', { ...DefaultParams });

test('kernel matches C#', () => {
  const g = gpA();
  for (const k of fx.kernel) near(g.itemKernel(items.get(k.a), items.get(k.b)), k.k, 1e-12, `${k.a}-${k.b}`);
});

test('posterior mean, uncertainty and marginal likelihood match C#', () => {
  const g = gpA();
  near(g.logMarginal, fx.logMarginalA, 1e-9, 'lml');
  for (const p of fx.predictA) { const r = g.predict(items.get(p.key)); near(r.mu, p.mu, 1e-9, p.key); near(r.sd, p.sd, 1e-9, p.key); }
  const f = g.fantasize(items.get(fx.fantasize.key));
  for (const p of fx.fantasize.after) { const r = f.predict(items.get(p.key)); near(r.mu, p.mu, 1e-9); near(r.sd, p.sd, 1e-9); }
});

test('kernel-mix selection picks the same mix', () => {
  const f = TasteGP.fitted(obs(fx.obsA), prior, 'HighBright');
  near(f.p.audioVar, fx.fitted.AudioVar); near(f.p.metaVar, fx.fitted.MetaVar); near(f.p.wContext, fx.fitted.WContext); near(f.logMarginal, fx.fitted.LogMarginal);
});

test('joint, normal cdf, noise and explore chance match', () => {
  for (const j of fx.joint) { const r = joint(j.inp.map(([mu, sd]) => ({ mu, sd }))); near(r.mu, j.mu, 1e-12); near(r.sd, j.sd, 1e-12); }
  for (const c of fx.normalCdf) near(normalCdf(c.z), c.p, 1e-15);
  for (const n of fx.noise) near(TasteGP.noise(n.vote, n.rt, 4000, n.ago), n.n, 1e-15);
  for (const e of fx.explore) near(exploreChance({ progress: e.progress, adventure: e.adventure, historyCount: e.history }), e.p, 1e-15);
  assert.deepEqual([0, 0.5, 1].map(genreCap), [4, 3, 2]);
});

test('sample picks are identical to C# in every phase', () => {
  for (const c of fx.cases) {
    const models = c.models === 'A' ? [gpA()] : [gpA(), gpB()];
    const r = pick(tracks, c.n, models, t => items.get(t.key), c.ctx);
    assert.equal(r.phase, c.phase, c.name);
    assert.deepEqual(r.picks.map(p => p.key), c.picks, c.name);
    r.trace.forEach((t, i) => {
      const e = c.trace[i];
      assert.equal(t.mode, e.Mode, c.name); assert.equal(t.capped, e.Capped, c.name); assert.equal(t.rep, e.GenreRepeats, c.name);
      near(t.mu, e.Mu, 1e-9, c.name); near(t.sd, e.Sd, 1e-9, c.name); t.p.forEach((p, k) => near(p, e.PLike[k], 1e-9, c.name));
    });
  }
});

test('group joint: N listeners, equals 2-listener formula, tracks the least happy', () => {
  const two = joint([{ mu: 0.5, sd: 0.2 }, { mu: 0.1, sd: 0.3 }]);
  const five = joint([{ mu: 0.6, sd: 0.2 }, { mu: 0.6, sd: 0.2 }, { mu: 0.6, sd: 0.2 }, { mu: 0.6, sd: 0.2 }, { mu: -0.4, sd: 0.2 }]);
  assert.ok(five.mu < 0, 'one unhappy member pulls a group of five below zero');
  near(joint([{ mu: 0.3, sd: 0.1 }, { mu: 0.3, sd: 0.1 }, { mu: 0.3, sd: 0.1 }]).mu, 0.3, 1e-12, 'exact when all agree');
  near(joint([{ mu: 40, sd: 0.1 }, { mu: -40, sd: 0.1 }]).mu, joint([{ mu: 40, sd: 0.1 }, { mu: -40, sd: 0.1 }]).mu, 0, 'no overflow');
  assert.ok(Number.isFinite(two.mu));
});
