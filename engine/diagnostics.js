// In-app diagnostics summary (web 3.0): the essentials of the lab's DiagReport (Diagnostics.cs), computed from the
// event log in the page, so the user can see how HookMe is doing (and copy the text) without the lab.
const positive = v => v === 'Love' || v === 'Keep' || v === 'Hooked';
const median = xs => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : null; };
const rate = (p, n) => (n ? p / n : null);

/** Exact Mann–Whitney AUC (ties count half), as in the lab. */
export function auc(pairs) {
  const pos = pairs.filter(c => c.pos).map(c => c.p), neg = pairs.filter(c => !c.pos).map(c => c.p);
  if (!pos.length || !neg.length) return 0.5;
  let s = 0;
  for (const a of pos) for (const b of neg) s += a > b ? 1 : a === b ? 0.5 : 0;
  return s / (pos.length * neg.length);
}

/** Pick mode as the user would understand it ("Focus>Probe" is a probe inside a focus phase; "Focus*" was preloaded). */
export const modeName = m => {
  const base = String(m ?? '?').replace(/\*$/, '');
  const k = base.includes('>') ? base.split('>')[1] : base;
  return { Probe: 'Something new', Focus: 'Near your taste', Guard: 'Safe bet', Explore: 'Branching out',
    Like: 'More like this', crowd: 'Similar listener' }[k] ?? k;
};

/** lines: the JSONL event log (store.logs). Returns numbers for the screen; summaryText() turns it into a report. */
export function summarize(lines, { recent = 8 } = {}) {
  const runs = new Map(), client = [], warnings = [];
  let bad = 0;
  for (const line of lines) {
    let e; try { e = typeof line === 'string' ? JSON.parse(line) : line; } catch { bad++; continue; }
    if (e.e === 'client') { client.push(e); continue; }
    if (e.e === 'log' || e.e === 'api_error') { warnings.push(e); continue; }
    if (!e.run) continue;
    const r = runs.get(e.run) ?? { id: e.run, start: null, picks: [], votes: [], lost: 0, finish: null, feedback: null, likes: 0, undos: 0 };
    runs.set(e.run, r);
    if (e.e === 'session_start') r.start = e;
    else if (e.e === 'pick') r.picks.push(e);
    else if (e.e === 'vote') r.votes.push(e);
    else if (e.e === 'undo') r.undos++;
    else if (e.e === 'more_like') r.likes++;
    else if (e.e === 'lost') r.lost++;
    else if (e.e === 'finish') r.finish = e;
    else if (e.e === 'feedback') r.feedback = e;
  }
  const calib = [], byMode = new Map(), tags = new Map(), sessions = [];
  const bump = (m, k, pos) => { const x = m.get(k) ?? { n: 0, pos: 0 }; x.n++; if (pos) x.pos++; m.set(k, x); };
  const ordered = [...runs.values()].filter(r => r.start || r.picks.length).sort((a, b) => String(a.start?.t ?? a.picks[0]?.t).localeCompare(String(b.start?.t ?? b.picks[0]?.t)));
  for (const r of ordered) {
    const profiles = (r.start?.profiles ?? []).map(p => p.id);
    // An undone vote is followed by a new one on the same sample: keep each listener's last word per sample.
    const last = new Map();
    for (const v of r.votes) last.set(`${v.key}|${v.profile}`, v);
    const votes = [...last.values()], judged = votes.filter(v => v.vote !== 'Skip');
    const pickBy = new Map(); for (const p of r.picks) if (!pickBy.has(p.key)) pickBy.set(p.key, p);
    const genres = [...r.picks].sort((a, b) => (a.i ?? 0) - (b.i ?? 0)).map(p => p.genres?.[0] ?? '?').slice(0, 16);
    const counts = new Map(); for (const g of genres) counts.set(g, (counts.get(g) ?? 0) + 1);
    for (const v of judged) {
      const pk = pickBy.get(v.key), pos = positive(v.vote);
      if (!pk) continue;
      bump(byMode, modeName(pk.mode), pos);
      const who = profiles.indexOf(v.profile);
      if (Array.isArray(pk.p) && who >= 0 && who < pk.p.length && Number.isFinite(pk.p[who])) calib.push({ p: pk.p[who], pos });
    }
    for (const t of r.feedback?.tags ?? []) tags.set(t, (tags.get(t) ?? 0) + 1);
    sessions.push({ id: r.id, at: r.start?.t ?? r.picks[0]?.t ?? null, listeners: profiles.length || 1, mood: r.start?.mood ?? null,
      samples: r.picks.length, judged: judged.length, liked: judged.filter(v => positive(v.vote)).length,
      hooked: judged.filter(v => v.vote === 'Hooked').length, likeRate: rate(judged.filter(v => positive(v.vote)).length, judged.length),
      radio: genres.length ? Math.max(...counts.values()) / genres.length : null, lost: r.lost, undos: r.undos, moreLike: r.likes,
      medianMs: median(judged.map(v => v.rt).filter(x => x > 0)), finished: !!r.finish, feedback: r.feedback?.tags ?? [] });
  }
  const firsts = client.filter(c => c.kind === 'first' && Number.isFinite(c.ms)).map(c => c.ms);
  const stalls = client.filter(c => c.kind === 'stall' && Number.isFinite(c.ms)).map(c => c.ms);
  const problems = new Map();
  for (const w of warnings) { const k = String(w.msg ?? w.error ?? w.e).slice(0, 120); problems.set(k, (problems.get(k) ?? 0) + 1); }
  for (const c of client.filter(c => c.kind === 'error')) { const k = 'Browser: ' + String(c.msg ?? '').slice(0, 110); problems.set(k, (problems.get(k) ?? 0) + 1); }
  const recentRuns = sessions.slice(-recent);
  const judgedRecent = recentRuns.reduce((a, s) => a + s.judged, 0), likedRecent = recentRuns.reduce((a, s) => a + s.liked, 0);
  const earlier = sessions.slice(0, -recent), judgedEarlier = earlier.reduce((a, s) => a + s.judged, 0);
  return {
    sessions: sessions.length, recent: recentRuns.reverse(), bad,
    likeRate: rate(likedRecent, judgedRecent), likeRateEarlier: judgedEarlier >= 20 ? rate(earlier.reduce((a, s) => a + s.liked, 0), judgedEarlier) : null,
    model: calib.length >= 10 ? { n: calib.length, auc: auc(calib), brier: calib.reduce((a, c) => a + (c.p - (c.pos ? 1 : 0)) ** 2, 0) / calib.length,
      base: calib.filter(c => c.pos).length / calib.length,
      bins: [[0, 0.2], [0.2, 0.4], [0.4, 0.6], [0.6, 0.8], [0.8, 1.01]].map(([lo, hi]) => { const b = calib.filter(c => c.p >= lo && c.p < hi); return { lo, hi: Math.min(hi, 1), n: b.length, liked: b.filter(c => c.pos).length }; }).filter(b => b.n) }
      : { n: calib.length },
    byMode: [...byMode].map(([mode, x]) => ({ mode, ...x, rate: rate(x.pos, x.n) })).sort((a, b) => b.n - a.n),
    firstSampleMs: median(firsts.slice(-10)), stalls: { n: stalls.length, medianMs: median(stalls), worstMs: stalls.length ? Math.max(...stalls) : null },
    problems: [...problems].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([msg, n]) => ({ msg, n })),
    tags: [...tags].sort((a, b) => b[1] - a[1]).map(([tag, n]) => ({ tag, n })),
  };
}

/** Plain-language verdict on whether the taste model is learning (AUC: 50 % = guessing). */
export function modelVerdict(m) {
  if (!m || m.n < 10) return `Not enough judged samples yet (${m?.n ?? 0} of 10).`;
  if (m.auc >= 0.7) return 'It predicts your taste well.';
  if (m.auc >= 0.6) return 'It is learning your taste.';
  return 'It is not reading your taste yet: keep voting, and use "Not this genre" when a whole genre is wrong.';
}

const P = x => (x == null ? '–' : `${Math.round(x * 100)}%`);
const S = ms => (ms == null ? '–' : `${(ms / 1000).toFixed(1)} s`);

/** The text "Copy report" puts on the clipboard (the same facts as the screen). */
export function summaryText(d, app = '') {
  const L = [`HookMe diagnostics summary ${app} · ${d.sessions} sessions`.trim(), ''];
  L.push(`Like rate, last ${d.recent.length} runs: ${P(d.likeRate)}${d.likeRateEarlier != null ? ` (earlier runs: ${P(d.likeRateEarlier)})` : ''}`);
  L.push(d.model.n >= 10 ? `Model: AUC ${P(d.model.auc)} over ${d.model.n} samples, Brier ${d.model.brier.toFixed(3)} (base rate ${P(d.model.base)}). ${modelVerdict(d.model)}` : `Model: ${modelVerdict(d.model)}`);
  for (const b of d.model.bins ?? []) L.push(`  predicted ${P(b.lo)}–${P(b.hi)}: liked ${b.liked}/${b.n}`);
  L.push(`First sample: ${S(d.firstSampleMs)} (median of last 10) · waits for audio: ${d.stalls.n}${d.stalls.n ? `, median ${S(d.stalls.medianMs)}, worst ${S(d.stalls.worstMs)}` : ''}`);
  if (d.byMode.length) { L.push('', 'Like rate by how the sample was chosen:'); for (const m of d.byMode) L.push(`  ${m.mode}: ${m.pos}/${m.n} = ${P(m.rate)}`); }
  L.push('', 'Recent runs (newest first):');
  for (const s of d.recent) L.push(`  ${String(s.at ?? '?').slice(0, 16).replace('T', ' ')} · ${s.listeners > 1 ? 'duo' : 'solo'} · ${s.liked}/${s.judged} liked · ${s.hooked} hooked · one-genre share ${P(s.radio)} · median ${S(s.medianMs)}${s.moreLike ? ` · more-like ×${s.moreLike}` : ''}${s.undos ? ` · undo ×${s.undos}` : ''}${s.lost ? ` · ${s.lost} lost` : ''}${s.feedback.length ? ` · "${s.feedback.join(', ')}"` : ''}`);
  if (d.tags.length) L.push('', 'Feedback: ' + d.tags.map(t => `${t.tag} ×${t.n}`).join(', '));
  if (d.problems.length) { L.push('', 'Most common problems:'); for (const p of d.problems) L.push(`  ${p.n} × ${p.msg}`); }
  return L.join('\n');
}
