import { pickWindow, pickHook, mixdown, describeClip, DESCRIPTOR_VERSION } from './window.js';
import { createEngine } from '../engine/api.js';
import { idbBackend } from '../engine/store.js';
import { browserHttp } from '../engine/catalog.js';
import { encodeShare, decodeShare, shareSeeds, SHARE_PREFIX } from '../engine/share.js';
import { matchCardBlob } from './card.js';
import { RoomClient, createRoom, roomExists, normCode } from './room.js';

// The web app runs the whole engine in this page: api() calls go to engine/api.js instead of a server.
// ?demo uses the offline demo catalog (generated tones) in its own storage, for trying things out and for tests.
const DEMO = new URLSearchParams(location.search).has('demo');
const DEMO_NO_SW = new URLSearchParams(location.search).has('nosw');   // tests can opt out of the offline cache
let engine;
const engineReady = createEngine({ backend: idbBackend(DEMO ? 'hookme-demo' : 'hookme'), http: browserHttp(), demo: DEMO,
  relay: new URLSearchParams(location.search).get('relay') ?? undefined }).then(e => (engine = e));

const $ = s => document.querySelector(s);
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const api = async (path, opts = {}) => {
  await engineReady;
  // Copies, like JSON over HTTP would be: the UI never edits engine state by accident.
  const r = await engine.api(path, { method: opts.method ?? 'GET', body: opts.body == null ? undefined : structuredClone(opts.body) });
  return r == null ? null : structuredClone(r);
};
/** Clip audio for "clip:KEY" URLs, from IndexedDB. */
async function clipBuffer(url) {
  await engineReady;
  const c = await engine.clip(url.replace(/^clip:/, ''));
  if (!c) throw new Error('clip not cached');
  return c.bytes.buffer.slice(c.bytes.byteOffset, c.bytes.byteOffset + c.bytes.byteLength);
}
function download(name, type, text) {
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(new Blob([text], { type })), download: name });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

const MOODS = [
  ['Any', 'Anything', 'no mood'], ['HighBright', 'Up', 'energetic, happy'], ['HighDark', 'Intense', 'energetic, dark'],
  ['LowBright', 'Easy', 'calm, warm'], ['LowDark', 'Moody', 'calm, dark'],
];
const VOTES = [['Love', '↑', 'W', 'Love it'], ['Keep', '→', 'D', 'Keep'], ['NotThis', '←', 'A', 'Not this one'], ['KillGenre', '↓', 'S', 'Not this genre']];
const KEYMAP = { ArrowUp: [0, 'Love'], ArrowRight: [0, 'Keep'], ArrowLeft: [0, 'NotThis'], ArrowDown: [0, 'KillGenre'], h: [0, 'Hooked'],
                 w: [1, 'Love'], d: [1, 'Keep'], a: [1, 'NotThis'], s: [1, 'KillGenre'], e: [1, 'Hooked'] };

let state, genres = [], settings, mood = 'Any', saveTimer;

// ---------- diagnostics: browser errors and audio stalls go into the trace that "Export diagnostics" sends ----------
const clog = (kind, msg, ms, key) => api('/api/clientlog', { method: 'POST', body: { kind, msg: String(msg ?? '').slice(0, 500), ms, key } }).catch(() => {});
addEventListener('error', e => clog('error', `${e.message} @ ${(e.filename || '').split('/').pop()}:${e.lineno}`));
addEventListener('unhandledrejection', e => clog('error', `unhandled: ${e.reason?.message ?? e.reason}`));
const FEEDBACK = ['Bangers', 'Good mix', 'Too samey', 'Too random', 'Locked onto my first like', 'Wrong part of the song',
                  'Too many duds', 'Wrong language', 'Too mainstream', 'Too obscure', 'Slow / waiting', 'Playlist missed my likes'];
const touch = matchMedia('(pointer: coarse)').matches;
const buzz = ms => { try { navigator.vibrate?.(ms); } catch {} };

// ---------- setup ----------
function show(id) {
  stopPreview?.();
  document.querySelectorAll('.screen').forEach(s => s.hidden = s.id !== id);
  if (id !== 'shared' && location.hash.startsWith(SHARE_PREFIX)) history.replaceState(null, '', location.pathname + location.search);
  if (id === 'history') loadHistory();
  if (id === 'taste') loadTaste();
  if (id === 'join') renderJoin();
  if (id === 'setup') { warmSoon(); applyUpdate(); }
}
document.querySelectorAll('[data-go]').forEach(b => b.onclick = () => show(b.dataset.go));

const profile = id => state.profiles.find(p => p.id === id);
const p1 = () => $('#p1').value;
let mode = 'solo';   // solo | converge (two phones) | duo (two people, one device)
const players = () => mode === 'duo' && $('#p2').value && $('#p2').value !== p1() ? [p1(), $('#p2').value] : [p1()];
const MODE_HELP = {
  solo: '',
  converge: 'You start; your friend opens HookMe on their phone → Join a friend → types the code. Music plays on this phone.',
  duo: 'Both of you on this device: you use the arrows, they use W A S D.',
};

async function refreshState() {
  state = await api('/api/state');
  const c = state.cache;
  $('#cacheLine').textContent = `${state.demo ? 'DEMO catalog · ' : ''}${c.ready} clips ready (aim ${c.target}) · ${c.status}${c.error ? ' · last error: ' + c.error : ''}`;
  if ($('#p1')?.value) hookLine();
  if ($('#ytClientId') && document.activeElement !== $('#ytClientId')) $('#ytClientId').value = state.youtube?.clientId ?? '';
  if ($('#ytAuto')) { $('#ytAuto').checked = !!state.youtube?.auto; $('#ytAuto').disabled = !state.youtube?.hasClient; }
}

// The listener is remembered on this device (a family shares a phone: each person's votes train their own taste).
const LAST = 'hookme.listener';
const remember = id => { try { localStorage.setItem(LAST, id); } catch { /* private mode */ } };
function renderProfiles() {
  const opts = state.profiles.map(p => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('');
  let keep1 = $('#p1').value;
  const keep2 = $('#p2').value;
  if (!keep1) { try { keep1 = localStorage.getItem(LAST) ?? ''; } catch { keep1 = ''; } }
  $('#p1').innerHTML = opts; $('#p2').innerHTML = opts;
  if (keep1 && state.profiles.some(p => p.id === keep1)) $('#p1').value = keep1;
  if (keep2) $('#p2').value = keep2; else if (state.profiles[1]) $('#p2').value = state.profiles.find(p => p.id !== p1())?.id ?? state.profiles[1].id;
  settings = structuredClone(profile(p1()).settings);
  renderWho();
}
function renderWho() {
  $('#whoChips').innerHTML = state.profiles.map(p => `<button class="whoChip${p.settings.kid ? ' kid' : ''}" data-id="${esc(p.id)}" aria-pressed="${p.id === p1()}">${esc(p.name)}</button>`).join('')
    + '<button class="whoChip add" id="whoNew" aria-label="Add a person">+ Add</button>';
  $('#whoChips').querySelectorAll('.whoChip[data-id]').forEach(b => b.onclick = () => {
    if (b.dataset.id === p1()) return;
    $('#p1').value = b.dataset.id; $('#p1').onchange();
  });
  $('#whoNew').onclick = () => { $('#whoAdd').hidden = false; $('#whoChips').hidden = true; $('#whoName').focus(); };
}
$('#whoCancel').onclick = () => { $('#whoAdd').hidden = true; $('#whoChips').hidden = false; };
$('#whoAdd').onsubmit = async e => {
  e.preventDefault();
  const name = $('#whoName').value.trim();
  if (!name) return;
  try {
    let p = await api('/api/profiles', { method: 'POST', body: { name } });
    if ($('#whoKid').checked) p = { ...p, ...await api(`/api/profiles/${encodeURIComponent(p.id)}/settings`, { method: 'PUT', body: { ...p.settings, kid: true } }) };
    state.profiles.push(p);
    $('#whoName').value = ''; $('#whoKid').checked = false; $('#whoAdd').hidden = true; $('#whoChips').hidden = false;
    renderProfiles(); $('#p1').value = p.id; $('#p1').onchange();
  } catch (err) { alertBox(err.message); }
};

function renderMoods() {
  $('#moods').innerHTML = MOODS.map(([id, name, sub]) =>
    `<button class="mood" data-m="${id}" aria-pressed="${id === mood}">${name}<small>${sub}</small></button>`).join('');
  $('#moods').querySelectorAll('.mood').forEach(b => b.onclick = () => { mood = b.dataset.m; renderMoods(); if (settings) renderPresets(); warmSoon(); });
}

const SLIDERS = [
  ['adventure', 'Familiar', 'Adventurous', 'How far from what you already like'],
  ['popularity', 'Indie', 'Superstar', 'How famous the artists are'],
  ['range', 'One lane', 'All over the map', 'How many genres in one run'],
];
function renderSettings() {
  $('#sliders').innerHTML = SLIDERS.map(([k, lo, hi, help]) => `
    <div class="slider"><div class="name">${help}</div>
      <input type="range" min="0" max="1" step="0.05" id="s-${k}" value="${settings[k]}" aria-label="${help}">
      <div class="ends"><span>${lo}</span><span>${hi}</span></div></div>`).join('');
  $('#timing').innerHTML = [
    ['budgetMinutes', 'Listening time', 1, settings.kid ? 3 : 15, 0.5, v => `${v} min`],
    ['sampleSeconds', 'Sample length', 2, 8, 0.5, v => `${v} s`],
    ['playlistLength', 'Playlist length', 10, settings.kid ? 20 : 80, 5, v => `${v} songs`],
  ].map(([k, label, min, max, step, fmt]) => `
    <div class="slider"><div class="name">${label}: <span id="v-${k}">${fmt(settings[k])}</span></div>
      <input type="range" min="${min}" max="${max}" step="${step}" id="s-${k}" value="${settings[k]}" aria-label="${label}"></div>`).join('');
  const fmts = { budgetMinutes: v => `${v} min`, sampleSeconds: v => `${v} s`, playlistLength: v => `${v} songs` };
  document.querySelectorAll('input[type=range]').forEach(r => r.oninput = () => {
    const k = r.id.slice(2);
    settings[k] = +r.value;
    if (fmts[k]) $(`#v-${k}`).textContent = fmts[k](r.value);
    planLine(); saveSoon();
  });
  $('#wifiOnly').checked = settings.wifiOnly;
  $('#wifiOnly').onchange = () => { settings.wifiOnly = $('#wifiOnly').checked; saveSoon(); };
  $('#kid').checked = settings.kid;
  $('#kid').onchange = async () => {
    clearTimeout(saveTimer);
    try {
      const p = await api(`/api/profiles/${encodeURIComponent(p1())}/settings`, { method: 'PUT', body: { ...settings, kid: $('#kid').checked } });
      Object.assign(profile(p1()), p);
      settings = structuredClone(p.settings); renderSettings(); renderWho(); warmSoon(100);
    } catch (err) { alertBox(err.message); }
  };
  document.body.classList.toggle('kid', settings.kid);
  $('#cleanOnly').disabled = $('#blind').disabled = settings.kid;
  $('#cleanOnly').checked = settings.cleanOnly;
  $('#cleanOnly').onchange = () => { settings.cleanOnly = $('#cleanOnly').checked; saveSoon(); };
  $('#blind').checked = settings.blind;
  $('#blind').onchange = () => { settings.blind = $('#blind').checked; saveSoon(); };
  $('#compare').checked = settings.compareHookFinders;
  $('#compare').onchange = () => { settings.compareHookFinders = $('#compare').checked; saveSoon(); };
  renderGenres(); renderRegion(); renderSeeds(); renderDecades(); renderPresets(); planLine();
}
// ---------- presets (web 2.9): mood + run settings under a name ----------
const PRESET_KEYS = ['budgetMinutes', 'sampleSeconds', 'playlistLength', 'adventure', 'popularity', 'range', 'decades', 'lovedGenres', 'hatedGenres', 'cleanOnly', 'languages', 'allowUnknownLanguage'];
const presetNow = () => JSON.stringify([mood, PRESET_KEYS.map(k => settings[k])]);
function renderPresets() {
  const list = settings.presets ?? [], now = presetNow();
  $('#presetChips').innerHTML = list.map((p, i) => `<span class="preset"><button class="chip" data-i="${i}" aria-pressed="${JSON.stringify([p.mood, PRESET_KEYS.map(k => p.s[k])]) === now}">${esc(p.name)}</button><button class="x" data-i="${i}" aria-label="Delete preset ${esc(p.name)}">×</button></span>`).join('')
    + (list.length < 8 ? '<button class="link" id="presetNew">Save these settings as a preset</button>' : '');
  $('#presetChips').querySelectorAll('.chip').forEach(b => b.onclick = () => {
    const p = list[+b.dataset.i];
    settings = { ...settings, ...structuredClone(p.s) }; mood = p.mood;
    renderMoods(); renderSettings(); saveSoon();
  });
  $('#presetChips').querySelectorAll('.x').forEach(b => b.onclick = () => { settings.presets = list.filter((_, i) => i !== +b.dataset.i); renderPresets(); saveSoon(); });
  if ($('#presetNew')) $('#presetNew').onclick = () => { $('#presetAdd').hidden = false; $('#presetChips').hidden = true; $('#presetName').focus(); };
}
$('#presetCancel').onclick = () => { $('#presetAdd').hidden = true; $('#presetChips').hidden = false; };
$('#presetAdd').onsubmit = e => {
  e.preventDefault();
  const name = $('#presetName').value.trim();
  if (!name) return;
  const p = { name, mood, s: Object.fromEntries(PRESET_KEYS.map(k => [k, structuredClone(settings[k])])) };
  settings.presets = [...(settings.presets ?? []).filter(x => x.name !== name), p].slice(-8);
  $('#presetName').value = ''; $('#presetAdd').hidden = true; $('#presetChips').hidden = false;
  renderPresets(); saveSoon();
};

function renderDecades() {
  const list = settings.decades ?? [];
  $('#decades').innerHTML = [1960, 1970, 1980, 1990, 2000, 2010, 2020].map(d =>
    `<button class="chip" data-d="${d}" aria-pressed="${list.includes(d)}">${d < 2000 ? `${String(d).slice(2)}s` : `${d}s`}</button>`).join('');
  $('#decades').querySelectorAll('.chip').forEach(b => b.onclick = () => {
    const d = +b.dataset.d;
    settings.decades = list.includes(d) ? list.filter(x => x !== d) : [...list, d].sort();
    renderDecades(); saveSoon();
  });
}

// ---------- quick start: artists you like ----------
const fansText = n => n >= 1e6 ? `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M fans` : n >= 1e3 ? `${Math.round(n / 1e3)}K fans` : n ? `${n} fans` : '';
function renderSeeds() {
  const list = settings.seedArtists ?? [];
  $('#seedChips').innerHTML = list.map(a => `<button class="chip seed" data-id="${esc(a.id)}" aria-label="Remove ${esc(a.name)}">${esc(a.name)} <span aria-hidden="true">×</span></button>`).join('');
  $('#seedChips').querySelectorAll('.seed').forEach(b => b.onclick = () => { settings.seedArtists = list.filter(a => a.id !== b.dataset.id); renderSeeds(); saveSoon(); });
  $('#seedQ').disabled = list.length >= 5;
  $('#seedQ').placeholder = list.length >= 5 ? 'That\'s 5: remove one to add another' : 'Search for an artist';
  const p = profile(p1());
  $('#seedNudge').hidden = !p || p.runs > 0 || list.length > 0;
}
let seedTimer = 0, seedAsk = 0;
$('#seedQ').oninput = () => {
  clearTimeout(seedTimer);
  const q = $('#seedQ').value.trim();
  if (q.length < 2) { $('#seedHits').hidden = true; return; }
  seedTimer = setTimeout(async () => {
    const ask = ++seedAsk;
    let hits = [];
    try { hits = await api(`/api/artists?q=${encodeURIComponent(q)}`); } catch { /* offline: no suggestions */ }
    if (ask !== seedAsk) return;   // a newer search is on its way
    const have = new Set((settings.seedArtists ?? []).map(a => a.id));
    hits = hits.filter(h => !have.has(h.id));
    $('#seedHits').innerHTML = hits.length ? hits.map(h => `<li><button type="button" data-id="${esc(h.id)}" data-name="${esc(h.name)}">${h.picture ? `<img src="${esc(h.picture)}" alt="" width="32" height="32" loading="lazy">` : '<span class="ph"></span>'}<b>${esc(h.name)}</b><small>${fansText(h.fans)}</small></button></li>`).join('')
      : '<li class="muted">No artist by that name.</li>';
    $('#seedHits').hidden = false;
    $('#seedHits').querySelectorAll('button').forEach(b => b.onclick = () => {
      settings.seedArtists = [...(settings.seedArtists ?? []), { id: b.dataset.id, name: b.dataset.name }].slice(0, 5);
      $('#seedQ').value = ''; $('#seedHits').hidden = true;
      renderSeeds(); saveSoon(); $('#seedQ').focus();
    });
  }, 300);
};
$('#seedQ').onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); $('#seedHits button')?.click(); } if (e.key === 'Escape') $('#seedHits').hidden = true; };
$('#seedOpen').onclick = () => { $('#seedFold').open = true; $('#seedFold').scrollIntoView({ block: 'start', behavior: 'smooth' }); setTimeout(() => $('#seedQ').focus(), 300); };

const REGIONS = [['US', 'United States'], ['CA', 'Canada'], ['GB', 'United Kingdom'], ['IE', 'Ireland'], ['AU', 'Australia'],
  ['NZ', 'New Zealand'], ['CR', 'Costa Rica'], ['MX', 'Mexico'], ['CO', 'Colombia'], ['AR', 'Argentina'], ['ES', 'Spain'],
  ['BR', 'Brazil'], ['PT', 'Portugal'], ['FR', 'France'], ['DE', 'Germany'], ['IT', 'Italy'], ['NL', 'Netherlands'],
  ['SE', 'Sweden'], ['JP', 'Japan'], ['KR', 'South Korea'], ['IN', 'India'], ['ZA', 'South Africa'], ['NG', 'Nigeria']];
function renderRegion() {
  const list = REGIONS.some(r => r[0] === settings.country) ? REGIONS : [[settings.country, settings.country], ...REGIONS];
  $('#country').innerHTML = list.map(([c, n]) => `<option value="${c}">${esc(n)}</option>`).join('');
  $('#country').value = settings.country;
  $('#country').onchange = () => { settings.country = $('#country').value; saveSoon(); };
  $('#langs').innerHTML = (state.languages || []).map(l =>
    `<button class="chip" data-l="${esc(l.code)}" aria-pressed="${settings.languages.includes(l.code)}">${esc(l.name)}</button>`).join('');
  $('#langs').querySelectorAll('.chip').forEach(b => b.onclick = () => {
    const c = b.dataset.l;
    settings.languages = settings.languages.includes(c) ? settings.languages.filter(x => x !== c) : [...settings.languages, c];
    renderRegion(); saveSoon();
  });
  $('#unknownLang').checked = settings.allowUnknownLanguage;
  $('#unknownLang').disabled = settings.languages.length === 0;
  $('#unknownLang').onchange = () => { settings.allowUnknownLanguage = $('#unknownLang').checked; saveSoon(); };
}

function renderGenres() {
  const st = g => settings.lovedGenres.includes(g) ? 'love' : settings.hatedGenres.includes(g) ? 'hate' : 'none';
  $('#genres').innerHTML = genres.map(g => `<button class="chip" data-g="${g.id}" data-s="${st(g.id)}">${esc(g.name)}</button>`).join('')
    || '<span class="muted">Genres load once the catalog answers.</span>';
  $('#genres').querySelectorAll('.chip').forEach(b => b.onclick = () => {
    const id = +b.dataset.g, s = b.dataset.s;
    settings.lovedGenres = settings.lovedGenres.filter(x => x !== id);
    settings.hatedGenres = settings.hatedGenres.filter(x => x !== id);
    if (s === 'none') settings.lovedGenres.push(id); else if (s === 'love') settings.hatedGenres.push(id);
    renderGenres(); saveSoon();
  });
}

// Mirrors Selector.SessionSize on the server.
function planned() {
  const p = profile(p1());
  const per = Math.max(settings.sampleSeconds, p.avgDecisionMs / 1000) + 0.6;
  return Math.min(120, Math.max(8, Math.floor(settings.budgetMinutes * 60 / per)));
}
function planLine() { $('#plan').textContent = `≈ ${planned()} samples in ${settings.budgetMinutes} min`; hookLine(); }

// Old vs new hook finder, from this listener's votes (score = average "landed" per sample).
function hookLine() {
  const hf = state.hookFinder?.[p1()], s = hf?.stats || {}, v1 = s.v1, v2 = s.v2;
  const el = $('#hookStats');
  if (!el) return;
  if (!v1 && !v2) { el.textContent = 'Hook finder: no data yet. Your fast likes and "hooked me" votes teach it.'; return; }
  const f = x => x ? `${(x.score * 100).toFixed(0)} (${x.samples} samples)` : '–';
  el.textContent = `Hook finder score, new ${f(v2)} vs old ${f(v1)}` + (s.crowd ? ` · similar listeners' hooks ${f(s.crowd)}` : '');
}

function saveSoon() {
  renderPresets?.();
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    const p = await api(`/api/profiles/${encodeURIComponent(p1())}/settings`, { method: 'PUT', body: settings });
    Object.assign(profile(p1()), p);
    warmSoon(100);
  }, 400);
}

$('#p1').onchange = () => {
  remember(p1());
  if ($('#p2').value === p1()) $('#p2').value = state.profiles.find(p => p.id !== p1())?.id ?? '';
  settings = structuredClone(profile(p1()).settings); renderSettings(); renderWho(); refreshState(); warmSoon();
};
$('#modeSeg').querySelectorAll('button').forEach(b => b.onclick = () => {
  mode = b.dataset.mode;
  $('#modeSeg').querySelectorAll('button').forEach(x => x.setAttribute('aria-pressed', x === b));
  $('#p2row').hidden = mode !== 'duo';
  $('#modeHelp').textContent = MODE_HELP[mode];
  warmSoon();
});
$('#addProfile').onsubmit = async e => {
  e.preventDefault();
  const name = $('#newName').value.trim();
  if (!name) return;
  await api('/api/profiles', { method: 'POST', body: { name } });
  $('#newName').value = '';
  await refreshState(); renderProfiles();
};

// ---------- audio ----------
let ctx;
const audio = () => (ctx ??= new AudioContext());
let current = null;

// Decoding needs no running audio: before the first tap (warm-up) an offline context decodes; the buffers play anywhere.
let offlineDecoder;
const decoder = () => ctx ?? (offlineDecoder ??= new OfflineAudioContext(2, 1, 44100));
async function loadSample(item) {
  const buf = await clipBuffer(item.clipUrl);
  const decoded = await decoder().decodeAudioData(buf);
  // Which window to play: where a similar listener got hooked > a window already chosen for this clip >
  // the new hook finder or (for half the samples while comparing) the old loudness picker.
  let offset = item.offset, picker = 'cached', features = null;
  if (item.hookOffset != null) { offset = item.hookOffset; picker = 'crowd'; }
  else if (offset == null) {
    const chans = [...Array(decoded.numberOfChannels)].map((_, i) => decoded.getChannelData(i));
    const mono = mixdown(chans), randomness = 0.2 + 0.4 * settings.adventure;
    const compare = session ? session.compareHookFinders : settings.compareHookFinders;
    const weights = session ? session.hookWeights : state?.hookFinder?.[p1()]?.weights;
    picker = compare && Math.random() < 0.5 ? 'v1' : 'v2';
    if (picker === 'v1') offset = pickWindow(mono, decoded.sampleRate, settings.sampleSeconds, { randomness });
    else ({ offset, features } = pickHook(mono, decoded.sampleRate, settings.sampleSeconds, { randomness, weights }));
    api('/api/clip-offset', { method: 'POST', body: { key: item.key, offset } }).catch(() => {});
  }
  offset = Math.min(offset, Math.max(0, decoded.duration - settings.sampleSeconds));
  if (item.needsAudio) fingerprintLater(item.key, decoded);
  return { ...item, buffer: decoded, offset, picker, features };
}

function play(sample, seconds = settings.sampleSeconds) {
  stop();
  const a = audio(), src = a.createBufferSource(), gain = a.createGain(), t = a.currentTime, fade = 0.06;
  src.buffer = sample.buffer;
  gain.gain.setValueAtTime(0, t);
  gain.gain.linearRampToValueAtTime(1, t + fade);
  gain.gain.setValueAtTime(1, t + seconds - fade);
  gain.gain.linearRampToValueAtTime(0, t + seconds);
  src.connect(gain).connect(a.destination);
  src.start(t, sample.offset, seconds);
  current = { src, gain };
  return new Promise(res => src.onended = res);
}
function stop() {
  if (!current) return;
  const { src, gain } = current, t = audio().currentTime;
  try { gain.gain.cancelScheduledValues(t); gain.gain.setValueAtTime(gain.gain.value, t); gain.gain.linearRampToValueAtTime(0, t + 0.05); src.stop(t + 0.06); } catch {}
  current = null;
}

// ---------- fingerprint check (calibration) ----------
const pct = x => `${Math.round(x * 100)}%`;
async function renderCalibration() {
  if (!$('#calBtn')) return;
  const c = await api('/api/calibration').catch(() => null);
  if (!c) return;
  const r = c.result;
  $('#calBtn').disabled = c.running;
  $('#calBtn').textContent = c.running ? 'Running…' : r ? 'Run it again' : 'Run the check';
  $('#calStatus').textContent = c.running ? c.status : r
    ? `Last check (${r.tracks} songs, ${r.playlists} playlists): same-playlist songs sound closer ${pct(r.aucWeighted)} of the time ` +
      `(50% = no signal; genre labels alone: ${pct(r.aucGenre)}). Most telling: ${r.telling.join(', ')}. Sound trust set to ${pct(r.audioTrust)}.`
    : (c.status !== 'idle' ? c.status : 'Not run yet.');
}
if ($('#calBtn')) $('#calBtn').onclick = async () => {
  try { await api('/api/calibration/start', { method: 'POST' }); } catch (e) { $('#calStatus').textContent = e.message; return; }
  renderCalibration();
};
setInterval(() => { if (!$('#setup').hidden) renderCalibration(); }, 4000);

// ---------- sound fingerprints (taste map) ----------
// The fingerprint is heavy on a phone (FFT over 30 s). Run it after the samples are queued, one at a time, so the
// first sample isn't waiting behind four analyses (web 1.0 trace: 8–10 s to first sample).
let fpChain = Promise.resolve();
function fingerprintLater(key, decoded) {
  fpChain = fpChain.then(() => new Promise(r => setTimeout(r, 1500))).then(() => postFingerprint(key, decoded)).catch(() => {});
}
function postFingerprint(key, decoded) {
  const chans = [...Array(decoded.numberOfChannels)].map((_, i) => decoded.getChannelData(i));
  const vector = Array.from(describeClip(mixdown(chans), decoded.sampleRate));
  return api('/api/analysis', { method: 'POST', body: { key, version: DESCRIPTOR_VERSION, vector } }).catch(() => {});
}
// Background: fingerprint cached clips while the app is idle, so the taste map can compare songs by sound.
async function analysisLoop() {
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  while (true) {
    const busy = document.hidden || (session && !finishing && !$('#play').hidden && queue.length < 2) || remote;
    if (busy) { await sleep(2000); continue; }
    const todo = await api('/api/analysis/todo?count=4').catch(() => []);
    if (!todo.length) { await sleep(15000); continue; }
    for (const t of todo) {
      try {
        const buf = await clipBuffer(t.clipUrl);
        // An offline context decodes without needing a user gesture, resampled to 22 kHz (enough for the fingerprint).
        await postFingerprint(t.key, await new OfflineAudioContext(1, 22050, 22050).decodeAudioData(buf));
      } catch { /* clip evicted or undecodable: skip */ }
      await sleep(60);
    }
  }
}

// ---------- warm-up: the first samples are chosen and decoded while you look at the setup screen ----------
// Same choice the session would make (engine peek); Start hands them over, so the first sample plays at once.
let warm = null, warmTimer;
const warmSig = () => JSON.stringify([players(), mood, settings]);
function warmSoon(ms = 500) { clearTimeout(warmTimer); warmTimer = setTimeout(warmUp, ms); }
async function warmUp() {
  if (session && !finishing) return;
  const sig = warmSig();
  if (warm?.sig === sig) return;
  const items = await api('/api/warmup', { method: 'POST', body: { profileIds: players(), mood, count: 2 } }).catch(() => []);
  if (sig !== warmSig()) return;                         // settings moved on meanwhile; a newer warm-up is queued
  warm = items.length ? { sig, items, samples: items.map(it => loadSample(it).catch(() => null)) } : null;
}

// ---------- session ----------
let session, queue = [], loading = 0, done = 0, finishing = false;

async function topUp() {
  while (!finishing && queue.length + loading < 4 && done + queue.length + loading < session.planned) {
    loading++;
    try {
      const items = await api(`/api/session/${session.id}/next?count=2`);
      if (!items.length) { console.warn('server returned no samples', done, queue.length, loading); session.planned = done + queue.length + loading - 1; break; }
      for (const it of items) queue.push(Object.assign(loadSample(it).then(x => {
        if (session.room && it.track) room?.client.toAll({ k: 'preload', track: it.track, offset: x.offset });   // friends' phones fetch it ahead
        return x;
      }).catch(e => {
        clog('error', `clip failed: ${e?.message ?? e}`, null, it.key);
        api(`/api/session/${session.id}/lost`, { method: 'POST', body: { key: it.key, offset: 0 } }).catch(() => {});
        return null;
      }), { key: it.key }));
    } finally { loading--; }
  }
}

$('#startBtn').onclick = async () => {
  audio().resume();
  mediaPrime();   // inside the tap: the browser only lets a page start media from a gesture
  $('#setupMsg').hidden = true;
  $('#startBtn').disabled = true; $('#startBtn').textContent = 'Warming up…';
  try {
    clearTimeout(saveTimer);
    await api(`/api/profiles/${encodeURIComponent(p1())}/settings`, { method: 'PUT', body: settings });
    const converge = mode === 'converge';
    const w = warm?.sig === warmSig() ? warm : null;
    warm = null;
    const s = await api('/api/session', { method: 'POST', body: { profileIds: players(), mood, converge,
      warm: w?.items.map(i => ({ key: i.key, trace: i.trace })) } });
    session = { ...s, players: players(), converge, kid: settings.kid && players().length === 1 && !converge };
    queue = []; done = 0; finishing = false; judged = []; undoAsked = false; $('#undoBtn').hidden = true;
    $('#likeBtn').hidden = session.kid || session.players.length > 1; $('#likeBtn').classList.remove('on');
    // Preloaded samples the engine accepted go first (a clip that failed to decode frees its slot, as usual).
    for (const [i, it] of (w?.items ?? []).entries()) {
      if (!s.warm?.includes(it.key)) continue;
      queue.push(Object.assign(w.samples[i].then(x => x ?? (api(`/api/session/${s.id}/lost`, { method: 'POST', body: { key: it.key, offset: 0 } }).catch(() => {}), null)), { key: it.key }));
    }
    renderVoteRows();
    mediaOn();
    $('#matchLine').hidden = true;
    show('play');
    $('#playHint').textContent = 'First run fetches music before it can start; later runs begin instantly from the cache.';
    topUp();
    if (converge) { await waitForPartner(); startHostPoll(); }
    else $('#joinBanner').hidden = true;
    loop();
  } catch (e) { alertBox(e.message); }
  finally { $('#startBtn').disabled = false; $('#startBtn').textContent = 'Start listening'; }
};

function renderVoteRows() {
  $('#play').classList.toggle('kidRun', !!session.kid);
  if (session.kid) {   // two huge buttons; no keys, no genre veto, no double-tap
    $('#voteRows').innerHTML = `<div class="votes kidVotes" data-p="0">
      <button data-v="Love" class="kidYes"><span class="kidIcon" aria-hidden="true">👍</span>Yes!</button>
      <button data-v="NotThis" class="kidNo"><span class="kidIcon" aria-hidden="true">👎</span>No</button></div>`;
    $('#voteRows').querySelectorAll('button').forEach(b => b.onclick = e => castVote(0, b.dataset.v, false, e.timeStamp));
    return;
  }
  const local = session.converge ? session.players.slice(0, 1) : session.players;   // the partner votes on their own phone
  $('#voteRows').innerHTML = local.map((pid, i) => `
    <div class="votes" data-p="${i}">
      ${local.length > 1 ? `<div class="who">${esc(profile(pid).name)}</div>` : ''}
      <button data-v="Hooked" class="hook"><kbd>${touch ? '2×' : i ? 'E' : 'H'}</kbd>Hooked me</button>
      ${VOTES.map(([v, k1, k2, label]) => `<button data-v="${v}"><kbd>${i ? k2 : k1}</kbd>${label}</button>`).join('')}
    </div>`).join('');
  $('#voteRows').querySelectorAll('.votes').forEach(row =>
    row.querySelectorAll('button').forEach(b => b.onclick = e => castVote(+row.dataset.p, b.dataset.v, false, e.timeStamp)));
}

let pending = null;   // { sample, started, votes: Map(playerIndex -> vote), resolve }
// `at`: the input event's own timestamp, so a busy moment on the page doesn't make a gut call look slow.
function castVote(player, vote, fromPartnerPhone = false, at = performance.now()) {
  if (!pending || pending.votes.has(player) || player >= session.players.length) return;
  const ms = Math.max(0, Math.round(at - pending.started));
  pending.votes.set(player, vote);
  if (fromPartnerPhone) {   // already recorded by their phone; just count it here
    if (pending.votes.size === session.players.length) pending.resolve();
    return;
  }
  if (vote === 'Hooked') buzz([30, 60, 30]); else if (vote !== 'Skip') buzz(25);
  $(`.votes[data-p="${player}"] [data-v="${vote}"]`)?.classList.add('chosen');
  const s = pending.sample;
  if (session.member) { memberVote(s, vote, ms); return; }   // a room member: the host counts it; this phone learns it
  api(`/api/session/${session.id}/vote`, { method: 'POST', body: {
    key: s.key, profileId: session.players[player], vote, reactionMs: ms,
    offset: s.offset, picker: s.picker, features: s.features, replays: pending.replays } }).catch(() => {});
  if (pending.votes.size === session.players.length) pending.resolve();
}

async function loop() {
  let waitFrom = performance.now();
  while (!finishing && done < session.planned) {
    topUp();
    if (!queue.length) { await new Promise(r => setTimeout(r, 150)); if (!loading && !queue.length) break; continue; }
    const sample = await queue.shift();
    if (!sample) continue;
    const waited = Math.round(performance.now() - waitFrom);
    if (done === 0) clog('first', 'time to first sample', waited, sample.key);
    else if (waited > 500) clog('stall', 'waited for next sample', waited, sample.key);
    done++;            // counted as soon as it leaves the queue, so in-flight math stays exact
    const r = await judge(sample);
    if (r !== 'undo') { judged.push(sample); if (judged.length > 5) judged.shift(); }
    if (undoAsked) await takeBack(r === 'undo' ? sample : null);
    $('#undoBtn').hidden = !judged.length || session.players.length > 1;
    waitFrom = performance.now();
    $('#progress').style.width = `${(100 * done / session.planned).toFixed(1)}%`;
  }
  if (done === 0 && !finishing) {
    // Nothing qualified: say so instead of producing an empty playlist.
    finishing = true;
    mediaOff();
    show('setup');
    $('#setupMsg').textContent = 'No music matched your settings. Loosen the language or genre filters (or allow unknown languages) and try again.';
    $('#setupMsg').hidden = false;
    return;
  }
  if (!finishing) await finish();
}

async function judge(sample) {
  const pulse = $('#pulse');
  pulse.className = 'pulse on';
  $('#count').textContent = `${done}`;
  $('#reveal').innerHTML = settings.blind ? '' : revealHtml(sample);
  document.querySelectorAll('.votes button').forEach(b => b.classList.remove('chosen'));
  $('#likeBtn').classList.remove('on');
  mediaMeta(sample);
  const decided = new Promise(res => pending = { sample, started: performance.now(), votes: new Map(), resolve: res, replays: 0 });
  play(sample);
  if (session.room) room?.client.toAll({ k: 'play', key: sample.key, i: done, offset: sample.offset });
  else if (session.converge) api(`/api/session/${session.id}/now`, { method: 'POST', body: { key: sample.key, offset: sample.offset } }).catch(() => {});
  const timeout = new Promise(res => setTimeout(res, (settings.sampleSeconds + (session.kid ? 8 : session.converge ? 4 : 3)) * 1000));   // small children take their time
  await Promise.race([decided, timeout, new Promise(res => finishWaiter = res), new Promise(res => undoWake = res)]);
  stop();
  if (undoAsked) { pending = null; return 'undo'; }   // back to the previous sample; this one plays again after it
  // Anyone who didn't vote in time counts as a skip (no signal).
  session.players.forEach((pid, i) => { if (!pending.votes.has(i)) castVote(i, 'Skip'); });
  if (session.room) {
    const votes = session.players.map((_, i) => pending.votes.get(i));
    room?.client.toAll({ k: 'tally', key: sample.key, i: done, planned: session.planned, votes: session.memberOf.map((m, i) => [m, votes[i]]) });
    $('#matchLine').textContent = `${votes.filter(v => ['Love', 'Keep', 'Hooked'].includes(v)).length} of ${votes.length} liked it`; $('#matchLine').hidden = false;
  }
  const v = [...pending.votes.values()][0];
  pulse.className = `pulse v-${v}`;
  $('#reveal').innerHTML = revealHtml(sample);
  pending = null;
  await new Promise(r => setTimeout(r, settings.blind ? 650 : 250));
}
let finishWaiter = () => {};

// ---------- undo (one person on this device; up to 5 samples back) ----------
let judged = [], undoAsked = false, undoWake = () => {};
function askUndo() {
  if (!session || finishing || session.players.length > 1 || !judged.length || undoAsked) return;
  undoAsked = true; undoWake();
}
async function takeBack(current) {
  undoAsked = false;
  const prev = judged.pop();
  if (current) { queue.unshift(Promise.resolve(current)); done--; }
  try { await api(`/api/session/${session.id}/undo`, { method: 'POST', body: { key: prev.key } }); }
  catch (e) { clog('error', `undo: ${e.message}`); return; }   // nothing taken back: carry on
  queue.unshift(Promise.resolve(prev)); done--;
  buzz(15);
  $('#progress').style.width = `${(100 * done / session.planned).toFixed(1)}%`;
}
$('#undoBtn').onclick = askUndo;
function replay() { if (!pending) return; pending.replays++; pending.started = performance.now(); play(pending.sample); }

// ---------- sync between your devices (web 3.3) ----------
// The engine does the work (engine/sync.js); the page turns it on, shows the state and syncs at the right moments:
// at start, after each run, when the page comes back to the front, and every 2 minutes on the setup screen.
const SYNC_PREFIX = '#sync=';
let syncTimer = null, syncView = { on: false };
const ago = iso => { const s = Math.round((Date.now() - Date.parse(iso)) / 1000); return s < 60 ? 'just now' : s < 3600 ? `${Math.round(s / 60)} min ago` : s < 86400 ? `${Math.round(s / 3600)} h ago` : new Date(iso).toLocaleDateString(); };
function renderSync() {
  const v = syncView;
  $('#syncOn').hidden = v.on; $('#syncAdd').hidden = $('#syncNow').hidden = $('#syncOff').hidden = !v.on;
  $('#syncLine').textContent = !v.on ? 'Keep your phone and computer in step: runs, votes and taste go both ways by themselves. Encrypted on this device; the relay can\'t read it. Settings stay per device.'
    : v.lastError ? `Sync problem: ${v.lastError}` : `Sync is on${v.devices > 1 ? ` with ${v.devices - 1} other device${v.devices > 2 ? 's' : ''}` : ' (add your other device)'}${v.lastAt ? ` · last synced ${ago(v.lastAt)}` : ''}.`;
}
async function syncNow(quiet = true) {
  if (!syncView.on || !engine) return;
  const r = await api('/api/sync/now', { method: 'POST' }).catch(e => ({ ...syncView, lastError: e.message }));
  syncView = r;
  const got = r.got ?? {};
  if (got.runsNew || got.people) {
    await refreshState(); renderProfiles();
    if (!quiet || !$('#setup').hidden) $('#syncMsg').textContent = `Got ${got.runsNew} run${got.runsNew === 1 ? '' : 's'} from your other device${got.people ? ` and ${got.people} ${got.people === 1 ? 'person' : 'people'}` : ''}.`;
  } else if (!quiet) $('#syncMsg').textContent = r.lastError ? '' : 'Up to date.';
  renderSync();
}
function syncSoon(ms = 1500) { clearTimeout(syncTimer); syncTimer = setTimeout(() => syncNow(), ms); }
async function syncLink() {
  const url = `${location.origin}${location.pathname}${SYNC_PREFIX}${syncView.key}`;
  if (touch && navigator.share) { try { await navigator.share({ title: 'HookMe sync link', text: 'Open this on your other device to sync HookMe (keep it private: it opens your music history).', url }); return; } catch (e) { if (e?.name === 'AbortError') return; } }
  $('#syncMsg').textContent = (await copyText(url, 'Link copied. Open it on your other device (send it to yourself; keep it private).')) ?? url;
}
$('#syncOn').onclick = async () => {
  $('#syncOn').disabled = true; $('#syncMsg').textContent = 'Turning on sync…';
  try { syncView = await api('/api/sync/enable', { method: 'POST' }); renderSync(); $('#syncMsg').textContent = 'Sync is on. Now open the link on your other device:'; await syncLink(); }
  catch (e) { $('#syncMsg').textContent = e.message; }
  finally { $('#syncOn').disabled = false; }
};
$('#syncAdd').onclick = () => syncLink();
$('#syncNow').onclick = () => { $('#syncMsg').textContent = 'Syncing…'; syncNow(false); };
$('#syncOff').onclick = async () => { syncView = await api('/api/sync/off', { method: 'POST' }); renderSync(); $('#syncMsg').textContent = 'Sync is off on this device. Your data here stays.'; };
let syncKey = null;
function syncOffer(key) {
  syncKey = key;
  history.replaceState(null, '', location.pathname + location.search);   // the key shouldn't sit in the address bar
  $('#dataFold').open = true; $('#syncAsk').hidden = false; show('setup');
  $('#syncAsk').scrollIntoView({ block: 'center' });
}
$('#syncNo').onclick = () => { syncKey = null; $('#syncAsk').hidden = true; };
$('#syncJoin').onclick = async () => {
  $('#syncJoin').disabled = true; $('#syncMsg').textContent = 'Syncing with your other device…';
  try {
    syncView = await api('/api/sync/enable', { method: 'POST', body: { key: syncKey } });
    $('#syncAsk').hidden = true; syncKey = null;
    await refreshState(); renderProfiles(); renderSync();
    const g = syncView.got ?? {};
    $('#syncMsg').textContent = syncView.lastError ? `Sync problem: ${syncView.lastError}` : `Synced: ${g.runsNew ?? 0} run${g.runsNew === 1 ? '' : 's'} came over${g.people ? `, ${g.people} ${g.people === 1 ? 'person' : 'people'} matched or added` : ''}, ${syncView.sent ?? 0} sent.`;
  } catch (e) { $('#syncMsg').textContent = e.message; }
  finally { $('#syncJoin').disabled = false; }
};
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') syncSoon(500); });
setInterval(() => { if (!$('#setup').hidden) syncNow(); }, 120_000);

// ---------- rooms: friends anywhere (web 3.2) ----------
// The host's engine picks for everyone (each member is a guest built from the votes their phone sends); every phone
// fetches and plays the clip itself and votes; the relay only passes messages. Spec: PLAN.md "Room in the app".
let room = null;   // { client, code, me, name, guests: Map(memberId → { gid, name, votes, clean }), m: member state }
const roomLink = code => `${location.origin}${location.pathname}#room=${code}`;
function roomScreen(code = '') {
  if (room) { renderRoom(); show('room'); return; }
  $('#roomAs').textContent = profile(p1())?.name ?? '';
  $('#roomStart').hidden = false; $('#roomLobby').hidden = true;
  if (code) { $('#roomCode').value = code; $('#roomMsg').textContent = `Tap Join to join room ${code}.`; }
  show('room');
}
$('#roomOpen').onclick = () => roomScreen();
$('#roomBack').onclick = () => roomScreen();
function roomAllowed() {
  if (profile(p1())?.settings.kid) { $('#roomMsg').textContent = "Kid profiles can't join rooms yet. Pick a grown-up's profile on the setup screen."; return false; }
  return true;
}
$('#roomCreate').onclick = async () => {
  if (!roomAllowed()) return;
  audio().resume(); mediaPrime();
  $('#roomCreate').disabled = true; $('#roomMsg').textContent = 'Making a room…';
  try { enterRoom(await createRoom()); } catch (e) { $('#roomMsg').textContent = e.message; }
  finally { $('#roomCreate').disabled = false; }
};
$('#roomJoinForm').onsubmit = async e => {
  e.preventDefault();
  if (!roomAllowed()) return;
  audio().resume(); mediaPrime();
  const code = normCode($('#roomCode').value);
  if (code.length !== 6) { $('#roomMsg').textContent = 'Room codes have 6 letters and numbers.'; return; }
  try {
    if (!await roomExists(code)) { $('#roomMsg').textContent = 'No room with that code. Rooms end 2 hours after the last activity.'; return; }
    enterRoom(code);
  } catch (err) { $('#roomMsg').textContent = err.message; }
};
function enterRoom(code) {
  const me = profile(p1());
  room = { code, me: me.id, name: me.name, guests: new Map(), m: null, status: 'Connecting…' };
  room.client = new RoomClient(code, me.name, {
    onWelcome: () => { if (!room.client.isHost) sendTaste(); room.status = room.client.isHost ? 'Invite friends with the code or the link. Start when they show up.' : 'Waiting for the host to start.'; renderRoom(); },
    onMembers: () => renderRoom(),
    onMessage: (from, d) => onRoomMsg(from, d).catch(e => clog('error', `room: ${e.message}`)),
    onError: e => { room && (room.status = e.msg); renderRoom(); },
    onState: st => { if (room && st === 'reconnecting') { room.status = 'Connection lost; reconnecting…'; renderRoom(); } },
  });
  room.client.connect();
  history.replaceState(null, '', `${location.pathname}${location.search}#room=${code}`);
  $('#roomTitle').textContent = code;
  $('#roomStart').hidden = true; $('#roomLobby').hidden = false;
  renderRoom(); show('room');
}
function renderRoom() {
  if (!room) return;
  const c = room.client, host = c.isHost;
  $('#roomMembers').innerHTML = c.members.map(m => {
    const st = !m.online ? 'offline' : m.id === c.host ? 'host' : host ? (room.guests.has(m.id) ? 'ready' : 'joining…') : m.id === c.id ? 'you' : 'here';
    return `<li><span>${esc(m.name)}${m.id === c.id ? ' (you)' : ''}</span><span class="st${st === 'ready' || st === 'host' ? ' ok' : ''}">${st}</span></li>`;
  }).join('');
  $('#roomStatus').textContent = room.status;
  const ready = [...room.guests.keys()].filter(id => c.members.find(m => m.id === id)?.online).length;
  $('#roomGo').hidden = !host;
  $('#roomGo').disabled = ready < 1;
  $('#roomGo').textContent = ready < 1 ? 'Waiting for friends…' : `Start listening together (${ready + 1} people)`;
  $('#roomShare').hidden = !host;
}
$('#roomShare').onclick = async () => {
  const url = roomLink(room.code), text = `Listen with me on HookMe: room ${room.code}`;
  if (touch && navigator.share) { try { await navigator.share({ title: 'HookMe room', text, url }); return; } catch (e) { if (e?.name === 'AbortError') return; } }
  room.status = (await copyText(`${text}\n${url}`, 'Invite copied. Paste it into a message.')) ?? url; renderRoom();
};
$('#roomLeave').onclick = () => leaveRoom();
function leaveRoom() {
  if (!room) return;
  room.client.close();
  if (room.client.isHost) api('/api/group/end', { method: 'POST' }).catch(() => {});
  room = null;
  history.replaceState(null, '', location.pathname + location.search);
  show('setup');
}
async function sendTaste() {
  const t = await api(`/api/group/taste/${encodeURIComponent(room.me)}`);
  room.client.send(room.client.host, { k: 'taste', name: t.name, clean: t.clean, obs: t.obs });
}

// Host: start a session with every online member whose taste has arrived.
$('#roomGo').onclick = async () => {
  audio().resume(); mediaPrime();
  const online = new Set(room.client.members.filter(m => m.online).map(m => m.id));
  const members = [...room.guests].filter(([id]) => online.has(id));
  if (!members.length) return;
  $('#roomGo').disabled = true;
  try {
    clearTimeout(saveTimer);
    await api(`/api/profiles/${encodeURIComponent(p1())}/settings`, { method: 'PUT', body: settings });
    const clean = settings.cleanOnly || members.some(([, g]) => g.clean);
    const s = await api('/api/session', { method: 'POST', body: { profileIds: [p1(), ...members.map(([, g]) => g.gid)], mood, group: true, clean } });
    session = { ...s, players: [p1(), ...members.map(([, g]) => g.gid)], memberOf: [room.client.id, ...members.map(([id]) => id)], converge: true, room: true, kid: false };
    queue = []; done = 0; finishing = false; judged = []; undoAsked = false; warm = null;
    $('#undoBtn').hidden = true; $('#likeBtn').hidden = true; $('#finishEarly').hidden = false;
    room.client.toAll({ k: 'start', mood, planned: s.planned, sampleSeconds: s.sampleSeconds, names: [room.name, ...members.map(([, g]) => g.name)] });
    renderVoteRows(); mediaOn();
    $('#matchLine').hidden = true; $('#joinBanner').hidden = true;
    $('#playHint').textContent = `Listening together: ${[room.name, ...members.map(([, g]) => g.name)].join(', ')}.`;
    show('play');
    topUp(); loop();
  } catch (e) { room.status = e.message; renderRoom(); }
  finally { $('#roomGo').disabled = false; }
};
// Host, after the playlist: everyone gets it; members send their (now updated) taste again for the next round.
async function roomDone(run) {
  const wire = await api(`/api/runs/${run.id}/wire`);
  room.client.toAll({ k: 'done', playlist: wire, match: run.match ? { compatibility: run.match.compatibility, bothLiked: run.match.bothLiked } : null, names: run.names });
  room.guests.clear();
  room.client.toAll({ k: 'resend' });
  room.status = 'Done! Start another round when everyone is back.';
}

async function onRoomMsg(from, d) {
  if (!room || !d || typeof d.k !== 'string') return;
  const c = room.client;
  if (c.isHost) {
    if (d.k === 'taste') {
      const g = await api('/api/group/guest', { method: 'POST', body: { id: from, name: d.name, obs: d.obs, clean: d.clean } });
      room.guests.set(from, { gid: g.id, name: String(d.name ?? 'Friend'), votes: g.votes, clean: !!d.clean });
      renderRoom();
    } else if (d.k === 'vote' && session?.room && pending?.sample.key === d.key) {
      const i = session.memberOf.indexOf(from);
      if (i > 0 && !pending.votes.has(i) && ['Love', 'Keep', 'NotThis', 'KillGenre', 'Hooked', 'Skip'].includes(d.vote)) {
        api(`/api/session/${session.id}/vote`, { method: 'POST', body: { key: d.key, profileId: session.players[i], vote: d.vote, reactionMs: Math.round(+d.rt || 0) } }).catch(() => {});
        castVote(i, d.vote, true);
      }
    }
    return;
  }
  if (from !== c.host) return;   // members take instructions from the host only
  if (d.k === 'resend') sendTaste();
  else if (d.k === 'start') memberStart(d);
  else if (d.k === 'preload' && room.m) memberPreload(d);
  else if (d.k === 'play' && room.m) memberPlay(d);
  else if (d.k === 'tally' && room.m) memberTally(d);
  else if (d.k === 'done' && room.m) memberDone(d);
}

// Member side: this phone plays what the host says, votes, and keeps its own run.
async function memberStart(d) {
  stop(); stopPreview?.();
  // Set up at once: the host's first samples follow right behind this message.
  const m = room.m = { run: null, preload: new Map(), seconds: +d.sampleSeconds || settings.sampleSeconds, planned: +d.planned || 30 };
  m.runP = api('/api/group/local/start', { method: 'POST', body: { profileId: room.me, mood: d.mood, room: room.code, names: d.names } }).then(r => { m.run = r.id; });
  session = { member: true, players: [room.me], planned: room.m.planned, kid: false, converge: false, room: false };
  pending = null; queue = []; done = 0;
  renderVoteRows(); mediaOff();
  $('#undoBtn').hidden = true; $('#likeBtn').hidden = true; $('#finishEarly').hidden = true; $('#matchLine').hidden = true; $('#joinBanner').hidden = true;
  $('#playHint').textContent = `Listening together: ${(d.names ?? []).join(', ')}. The host's phone picks the songs.`;
  $('#progress').style.width = '0%'; $('#count').textContent = ''; $('#reveal').innerHTML = '';
  show('play');
}
function memberPreload(d) {
  if (!d.track?.key || room.m.preload.has(d.track.key)) return;
  const names = (d.track.genres ?? []).map(g => genres.find(x => x.id === g)?.name).filter(Boolean);
  room.m.preload.set(d.track.key, (async () => {
    const c = await api('/api/group/clip', { method: 'POST', body: { track: d.track, country: settings.country } });
    const decoded = await decoder().decodeAudioData(await clipBuffer(c.clipUrl));
    return { key: d.track.key, title: d.track.title, artist: d.track.artist, genres: names, track: d.track, buffer: decoded,
      offset: Math.min(Math.max(0, +d.offset || 0), Math.max(0, decoded.duration - room.m.seconds)) };
  })().catch(() => null));
}
async function memberPlay(d) {
  const p = room.m.preload.get(d.key);
  const s = p ? await p : null;
  if (!s) { room.client.send(room.client.host, { k: 'vote', key: d.key, vote: 'Skip', rt: 0 }); return; }   // couldn't load it here
  room.m.now = d.key;
  $('#count').textContent = `${d.i}`;
  $('#pulse').className = 'pulse on';
  $('#reveal').innerHTML = settings.blind ? '' : revealHtml(s);
  $('#matchLine').hidden = true;
  document.querySelectorAll('.votes button').forEach(b => b.classList.remove('chosen'));
  pending = { sample: s, started: performance.now(), votes: new Map(), resolve: () => {}, replays: 0 };
  mediaMeta?.(s);
  play(s, room.m.seconds);
}
function memberVote(s, vote, ms) {
  room.client.send(room.client.host, { k: 'vote', key: s.key, vote, rt: ms });
  const m = room.m;
  m.runP.then(() => api('/api/group/local/vote', { method: 'POST', body: { run: m.run, track: s.track, vote, rt: ms } })).catch(() => {});
}
function memberTally(d) {
  if (room.m.now !== d.key) return;
  stop();
  const mine = pending?.votes.get(0) ?? 'Skip', votes = (d.votes ?? []).map(x => x[1]);
  $('#pulse').className = `pulse v-${mine}`;
  if (pending?.sample) $('#reveal').innerHTML = revealHtml(pending.sample);
  $('#matchLine').textContent = `${votes.filter(v => ['Love', 'Keep', 'Hooked'].includes(v)).length} of ${votes.length} liked it`; $('#matchLine').hidden = false;
  $('#progress').style.width = `${(100 * (+d.i || 0) / Math.max(1, +d.planned || room.m.planned)).toFixed(1)}%`;
  room.m.preload.delete(d.key);
  pending = null;
}
async function memberDone(d) {
  stop(); pending = null;
  await room.m.runP;
  await new Promise(r => setTimeout(r, 300));   // the last vote's local save goes first
  const r = await api('/api/group/local/finish', { method: 'POST', body: { run: room.m.run, playlist: d.playlist, match: d.match } });
  room.m = null; session = null;
  $('#finishEarly').hidden = false;
  room.status = 'Done! Waiting for the host to start another round.';
  renderResult({ ...r, names: d.names ?? r.names, match: null });
  show('result');
  syncSoon(3000);
}
addEventListener('hashchange', () => {
  const m = location.hash.match(/^#room=([A-Za-z0-9]{6})$/); if (m && !room && engine) roomScreen(normCode(m[1]));
  if (location.hash.startsWith(SYNC_PREFIX) && engine) syncOffer(location.hash.slice(SYNC_PREFIX.length));
});

// ---------- lock screen and headset controls (web 3.0) ----------
// Samples play through Web Audio, which the phone's media controls can't see. A looping, nearly silent <audio> element
// makes the page a media player while a session runs, so the lock screen, earbuds and media keys can vote:
// ⏭ next = Love, ⏮ previous = Not this one, ⏯ play/pause = Keep (kid runs: next = Yes, previous = No).
const MS = 'mediaSession' in navigator ? navigator.mediaSession : null;
let msEl = null, msOn = false;
function quietWav(seconds = 10, rate = 8000) {
  const n = seconds * rate, buf = new ArrayBuffer(44 + n * 2), v = new DataView(buf);
  const w = (o, t) => [...t].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  w(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); w(8, 'WAVEfmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); w(36, 'data'); v.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) v.setInt16(44 + i * 2, (i * 7919) % 3 - 1, true);   // ±1 LSB: inaudible, but not digital silence
  return buf;
}
function mediaPrime() {
  if (!MS) return;
  msEl ??= Object.assign(new Audio(URL.createObjectURL(new Blob([quietWav()], { type: 'audio/wav' }))), { loop: true, preload: 'auto' });
  msEl.play().catch(() => {});
}
function mediaOn() {
  if (!MS || !session || session.converge || session.players.length > 1) { mediaOff(); return; }
  msOn = true;
  const vote = v => () => { if (pending && msOn) castVote(0, v); MS.playbackState = 'playing'; };
  const handlers = session.kid ? { nexttrack: vote('Love'), previoustrack: vote('NotThis'), play: () => {}, pause: () => {} }
    : { nexttrack: vote('Love'), previoustrack: vote('NotThis'), play: vote('Keep'), pause: vote('Keep') };
  for (const [a, h] of Object.entries(handlers)) { try { MS.setActionHandler(a, h); } catch { /* not supported here */ } }
  MS.playbackState = 'playing';
}
function mediaMeta(sample) {
  if (!MS || !msOn) return;
  const hidden = settings.blind;
  try {
    MS.metadata = new MediaMetadata({ title: hidden ? `Sample ${done} of ${session.planned}` : sample.title, artist: hidden ? 'HookMe' : sample.artist,
      album: session.kid ? '⏭ Yes  ·  ⏮ No' : '⏭ Love  ·  ⏮ Not this one  ·  ⏯ Keep',
      artwork: [{ src: 'app/icons/icon-192.png', sizes: '192x192', type: 'image/png' }, { src: 'app/icons/icon-512.png', sizes: '512x512', type: 'image/png' }] });
  } catch { /* MediaMetadata missing */ }
}
function mediaOff() {
  if (!MS) return;
  msOn = false;
  for (const a of ['nexttrack', 'previoustrack', 'play', 'pause']) { try { MS.setActionHandler(a, null); } catch {} }
  try { MS.metadata = null; MS.playbackState = 'none'; } catch {}
  msEl?.pause();
}

// ---------- "More like this" (web 3.0): counts as Love, and the next few samples lean towards this one ----------
// Samples already chosen and decoded go back to the engine, so the change is heard from the very next sample.
async function moreLike(at = performance.now()) {
  if (!pending || !session || session.kid || session.member || session.players.length > 1 || pending.liked) return;
  const s = pending.sample;
  pending.liked = true;
  $('#likeBtn').classList.add('on');
  const requeue = queue.map(p => p.key).filter(Boolean);
  queue = [];
  if (!pending.votes.has(0)) castVote(0, 'Love', false, at);
  try {
    await api(`/api/session/${session.id}/like`, { method: 'POST', body: { key: s.key, requeue } });
    $('#playHint').textContent = 'More like this one coming up.';
  } catch (e) { clog('error', `more like this: ${e.message}`); }
  topUp();
}
$('#likeBtn').onclick = e => moreLike(e.timeStamp);
const revealHtml = s => `<b>${esc(s.title)}</b>${esc(s.artist)}${s.genres.length ? ' · ' + esc(s.genres.join(', ')) : ''}`;

document.addEventListener('keydown', e => {
  if (e.target.matches('input,select,textarea')) return;
  if (!$('#play').hidden && ['Backspace', 'z', 'Z'].includes(e.key)) { e.preventDefault(); askUndo(); return; }
  if (!$('#play').hidden && (e.key === 'm' || e.key === 'M')) { e.preventDefault(); moreLike(e.timeStamp); return; }
  if (!$('#play').hidden && pending) {
    let k = KEYMAP[e.key] ?? KEYMAP[e.key.toLowerCase()];
    if (session.kid) k = k && k[0] === 0 ? [0, k[1] === 'Love' || k[1] === 'Keep' ? 'Love' : k[1] === 'Hooked' ? null : 'NotThis'] : null;
    if (k && !k[1]) k = null;
    if (k && !(session.converge && k[0] > 0)) { e.preventDefault(); castVote(k[0], k[1], false, e.timeStamp); }
    else if (e.key === ' ') { e.preventDefault(); replay(); }
    else if (e.key === 'Enter' || e.key === 'Escape') session.players.forEach((_, i) => castVote(i, 'Skip'));
  } else if (!$('#playoff').hidden && duel) {
    if (['ArrowLeft', 'a', 'A', '1'].includes(e.key)) duel.pick('a');
    if (['ArrowRight', 'd', 'D', '2'].includes(e.key)) duel.pick('b');
  }
});

// Swipes: up love, right keep, left not this one, down not this genre; tap the circle to replay.
// In the playoff: swipe left = A, right = B.
function onSwipe(el, handler) {
  let start = null;
  el.addEventListener('pointerdown', e => { if (e.pointerType !== 'mouse') start = { x: e.clientX, y: e.clientY, t: performance.now(), target: e.target }; });
  el.addEventListener('pointercancel', () => start = null);
  el.addEventListener('pointerup', e => {
    if (!start) return;
    const dx = e.clientX - start.x, dy = e.clientY - start.y, dist = Math.hypot(dx, dy), t = start.target, start_t = start.t;
    start = null;
    if (dist < 12) { handler(performance.now() - start_t >= 450 ? 'hold' : 'tap', t, e.timeStamp); return; }
    if (dist < 50) return;
    handler(Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? 'right' : 'left') : (dy > 0 ? 'down' : 'up'), t, e.timeStamp);
  });
}
const SWIPE_VOTE = { up: 'Love', right: 'Keep', left: 'NotThis', down: 'KillGenre' };
// On the circle: double-tap = hooked me, press and hold = replay.
let lastTap = 0;
onSwipe($('#play'), (dir, target, at) => {
  if (!pending || session.kid) return;   // a small child's taps and smears shouldn't count as votes
  if (dir === 'hold') { if (target.closest('#pulse')) replay(); return; }
  if (dir === 'tap') {
    if (!target.closest('#pulse')) return;
    const now = performance.now();
    if (now - lastTap < 320) { lastTap = 0; castVote(0, 'Hooked', false, at); } else lastTap = now;
    return;
  }
  castVote(0, SWIPE_VOTE[dir], false, at);
});
onSwipe($('#playoff'), dir => { if (duel && dir === 'left') duel.pick('a'); if (duel && dir === 'right') duel.pick('b'); });
if (touch) {
  document.querySelector('.go .keys').textContent = 'Swipe up to love, right to keep, left for not this one, down for not this genre. Double-tap the circle when a song hooks you; hold it to replay. "More like this" steers the next few samples towards the one playing.';
  document.querySelector('#playoff .muted').textContent = "You'll hear A, then B. Swipe ← for A or → for B (or tap).";
}

$('#finishEarly').onclick = () => { finishing = true; finishWaiter(); finish(); };

// ---------- converge: host side ----------
let hostPoll = null;
function showMatch(el, m) {
  if (!m || !m.samples) { el.hidden = true; return; }
  if (m.agree + m.disagree < 3) { el.textContent = 'Match: finding out…'; el.hidden = false; return; }
  const up = m.previous != null ? ` (last time ${m.previous}%)` : '';
  el.textContent = `Match ${m.compatibility}%${up} · ${m.bothLiked} you both liked`;
  el.hidden = false;
}
async function waitForPartner() {
  const banner = $('#joinBanner');
  banner.innerHTML = `Your friend: HookMe → <i>Join a friend</i> → code<b>${esc(session.joinCode)}</b><button id="soloGo" class="link">Start without them</button>`;
  banner.hidden = false;
  let go = false;
  $('#soloGo').onclick = () => go = true;
  $('#count').textContent = '…';
  while (!go && !finishing) {
    const now = await api(`/api/session/${session.id}/now`).catch(() => null);
    if (now && now.players.length === 2) {
      session.players = now.players.map(p => p.id);
      banner.textContent = `${now.players[1].name} joined. Here we go!`;
      buzz([20, 40, 20]);
      await new Promise(r => setTimeout(r, 900));
      break;
    }
    await new Promise(r => setTimeout(r, 700));
  }
  banner.hidden = true;
}
function startHostPoll() {
  clearInterval(hostPoll);
  hostPoll = setInterval(async () => {
    if (finishing) return clearInterval(hostPoll);
    const now = await api(`/api/session/${session.id}/now`).catch(() => null);
    if (!now) return;
    if (now.players.length === 2) session.players = now.players.map(p => p.id);   // partner may join late
    showMatch($('#matchLine'), now.match);
    if (pending && now.key === pending.sample.key)
      session.players.forEach((pid, i) => { if (i > 0 && now.votes[pid]) castVote(i, now.votes[pid], true); });
  }, 300);
}

// ---------- converge: partner's phone ----------
let remote = null;   // { id, me, key, started, voted, poll }
async function renderJoin() {
  await refreshState();
  $('#joinWho').innerHTML = state.profiles.map(p => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('');
}
$('#joinAdd').onclick = async () => {
  const name = $('#joinNewName').value.trim();
  if (!name) return;
  const p = await api('/api/profiles', { method: 'POST', body: { name } });
  $('#joinNewName').value = '';
  await renderJoin(); $('#joinWho').value = p.id;
};
$('#joinForm').onsubmit = async e => {
  e.preventDefault();
  $('#joinMsg').textContent = '';
  try {
    const j = await api('/api/join', { method: 'POST', body: { code: $('#joinCode').value.trim(), profileId: $('#joinWho').value } });
    remote = { id: j.id, me: j.profileId, key: null, started: 0, voted: null };
    $('#rWho').textContent = `You're ${profile(j.profileId)?.name ?? 'in'}`;
    $('#rStatus').textContent = 'Joined! Waiting for the first song…';
    show('remote');
    buzz([20, 40, 20]);
    remote.poll = setInterval(remoteTick, 250);
  } catch (err) { $('#joinMsg').textContent = err.message; }
};
async function remoteTick() {
  const now = await api(`/api/session/${remote.id}/now`).catch(() => null);
  if (!now) return;
  if (now.phase === 'done') {
    clearInterval(remote.poll);
    const r = await api(`/api/runs/${now.runId}`);
    remote = null;
    renderResult(r); show('result');
    return;
  }
  showMatch($('#rMatch'), now.match);
  if (now.key && now.key !== remote.key) {
    remote.key = now.key; remote.started = performance.now(); remote.voted = now.votes[remote.me] ?? null;
    $('#rCount').textContent = now.index;
    $('#rPulse').className = 'pulse on';
    $('#rStatus').textContent = 'Listen… then vote';
    document.querySelectorAll('#rVotes button').forEach(b => b.classList.remove('chosen'));
  }
}
function remoteVote(vote) {
  if (!remote || !remote.key || remote.voted) return;
  remote.voted = vote;
  vote === 'Hooked' ? buzz([30, 60, 30]) : buzz(25);
  $(`#rVotes [data-v="${vote}"]`)?.classList.add('chosen');
  $('#rPulse').className = `pulse v-${vote}`;
  $('#rStatus').textContent = 'Got it. Waiting for the next one…';
  api(`/api/session/${remote.id}/vote`, { method: 'POST', body: { key: remote.key, profileId: remote.me, vote, reactionMs: Math.round(performance.now() - remote.started) } })
    .catch(err => { remote.voted = null; $('#rStatus').textContent = err.message; });
}
$('#rVotes').querySelectorAll('button').forEach(b => b.onclick = () => remoteVote(b.dataset.v));
let rLastTap = 0;
onSwipe($('#remote'), (dir, target) => {
  if (dir === 'hold') return;
  if (dir === 'tap') {
    if (!target.closest('#rPulse')) return;
    const t = performance.now();
    if (t - rLastTap < 320) { rLastTap = 0; remoteVote('Hooked'); } else rLastTap = t;
    return;
  }
  remoteVote(SWIPE_VOTE[dir]);
});
document.addEventListener('keydown', e => {
  if ($('#remote').hidden || e.target.matches('input,select,textarea')) return;
  const v = { ArrowUp: 'Love', ArrowRight: 'Keep', ArrowLeft: 'NotThis', ArrowDown: 'KillGenre', h: 'Hooked', H: 'Hooked' }[e.key];
  if (v) { e.preventDefault(); remoteVote(v); }
});

// ---------- playoff ----------
let duel = null;
async function finish() {
  finishing = true;
  stop();
  mediaOff();
  clearInterval(hostPoll);
  const pairs = await api(`/api/session/${session.id}/playoff`, { method: 'POST' }).catch(() => []);
  if (pairs.length && !session.room) await runPlayoff(pairs);   // rooms skip the A/B playoff (five people, one phone each)
  // The extra songs were being fetched during the playoff. If they still aren't in after a moment, say what's
  // happening instead of leaving the last screen hanging.
  const building = setTimeout(async () => {
    show('building');
    const b = await api(`/api/session/${session.id}/building`).catch(() => null), n = b?.seeds?.length ?? 0;
    $('#buildStatus').textContent = n === 0 ? 'Picking the best of what you heard…'
      : `Finding more like ${n === 1 ? b.seeds[0] : n === 2 ? b.seeds.join(' and ') : `${b.seeds[0]}, ${b.seeds[1]} and ${n - 2} more`}…`;
  }, 250);
  try {
    const run = await api(`/api/session/${session.id}/finish`, { method: 'POST' });
    clearTimeout(building);
    renderResult(run);
    show('result');
    syncSoon(3000);
    if (session.room && room) roomDone(run);
    if (state?.youtube?.auto && state.youtube.hasClient) ytAuto();
  } catch (e) { clearTimeout(building); alertBox(e.message); show('setup'); }
  refreshState();
}

async function runPlayoff(pairs) {
  show('playoff');
  let skip = false;
  $('#skipPlayoff').onclick = () => { skip = true; duel?.pick(null); };
  for (let i = 0; i < pairs.length && !skip; i++) {
    $('#duelStatus').textContent = `Round ${i + 1} of ${pairs.length}`;
    const [a, b] = await Promise.all([loadSample(pairs[i].a), loadSample(pairs[i].b)]).catch(() => [null, null]);
    if (!a || !b) continue;
    const choice = await new Promise(async res => {
      duel = { pick: res };
      $('#duelA').onclick = () => res('a'); $('#duelB').onclick = () => res('b');
      for (const [btn, s] of [['#duelA', a], ['#duelB', b]]) {
        if (!duel) return;
        $(btn).classList.add('playing'); await play(s); $(btn).classList.remove('playing');
      }
    });
    stop(); duel = null;
    document.querySelectorAll('.choice').forEach(c => c.classList.remove('playing'));
    if (!choice) break;
    const [w, l] = choice === 'a' ? [a, b] : [b, a];
    await api(`/api/session/${session.id}/duel`, { method: 'POST', body: { winner: w.key, loser: l.key } }).catch(() => {});
  }
}

// ---------- results ----------
let run;
function renderResult(r) {
  run = r;
  const when = new Date(r.startedAt).toLocaleString();
  $('#resultTitle').textContent = r.names?.length >= 2 ? `Our playlist: ${r.names.slice(0, -1).join(', ')} & ${r.names.at(-1)}` : `${r.playlist.length} songs from ${r.votes} gut calls`;
  const m = r.match;
  $('#matchBanner').hidden = !m;
  if (m) $('#matchBanner').textContent = `${m.compatibility}% match · ${m.bothLiked} songs you both liked` +
    (m.previous != null ? ` · ${m.compatibility >= m.previous ? 'up' : 'down'} from ${m.previous}%` : '') +
    (m.sessions > 2 ? ` · ${m.first}% → ${m.compatibility}% over ${m.sessions} sessions` : '');
  $('#resultMeta').textContent = `${when} · mood: ${MOODS.find(m => m[0] === r.mood)?.[1] ?? r.mood}`;
  $('#tracks').innerHTML = r.playlist.map(t => `
    <li><div><b>${esc(t.title)}</b> — ${esc(t.artist)}<div class="why">${esc(t.why)}</div></div>
      <div class="links"><button class="pv" data-k="${esc(t.key)}" aria-label="Play ${esc(t.title)}">Play</button><a href="${esc(t.youtube)}" target="_blank" rel="noopener">YouTube</a><a href="${esc(t.amazon)}" target="_blank" rel="noopener">Amazon</a></div></li>`).join('');
  $('#tracks').querySelectorAll('.pv').forEach(b => b.onclick = () => preview(b));
  $('#exportMsg').hidden = true;
  renderFeedback(r);
  if (state?.youtube?.hasClient) loadGis().catch(() => {});
  if (r.youTubePlaylistUrl) note(`YouTube playlist: <a href="${esc(r.youTubePlaylistUrl)}" target="_blank" rel="noopener">open it</a>` +
    (r.youTubeLeft > 0 ? `. ${r.youTubeLeft} songs still to add.` : ''));
  ytButtonLabel();
  ytQueue();
  $('#cardBtn').hidden = !(r.match && r.names?.length === 2);
  $('#roomBack').hidden = !room;
}

// ---------- match card (web 3.0): a picture of a duo run's match, to share ----------
const BOTH = /^(You both|It hooked both)/;
async function matchCard() {
  const m = run.match;
  const songs = [...run.playlist.filter(t => BOTH.test(t.why)), ...run.playlist.filter(t => !BOTH.test(t.why))].slice(0, 3);
  const blob = await matchCardBlob({ names: run.names, compatibility: m.compatibility, bothLiked: m.bothLiked, previous: m.previous,
    songs, date: new Date(run.startedAt), url: 'kesslertomtwo.github.io/HookMe' });
  const name = `HookMe match ${run.names.join(' and ')}.png`.replace(/[^\p{L}\p{N} ._-]/gu, '');
  const file = new File([blob], name, { type: 'image/png' });
  const url = URL.createObjectURL(blob);
  note(`<img class="cardImg" src="${url}" alt="Match card: ${esc(run.names.join(' and '))}, ${m.compatibility}%"><a id="cardSave" href="${url}" download="${esc(name)}">Save the picture</a>`);
  if (touch && navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file], title: 'Our HookMe match', text: `${m.compatibility}% match on HookMe` }); } catch { /* closed: the picture stays on screen */ }
  }
}
$('#cardBtn').onclick = () => matchCard().catch(e => note(esc(e.message)));
function renderFeedback(r) {
  const picked = new Set(r.feedback?.tags ?? []);
  $('#fbTags').innerHTML = FEEDBACK.map(t => `<button class="chip" aria-pressed="${picked.has(t)}">${esc(t)}</button>`).join('');
  $('#fbTags').querySelectorAll('.chip').forEach(b => b.onclick = () => b.setAttribute('aria-pressed', b.getAttribute('aria-pressed') !== 'true'));
  $('#fbNote').value = r.feedback?.note ?? '';
  $('#fbMsg').textContent = r.feedback ? 'Saved.' : '';
  $('#fbSave').onclick = async () => {
    const tags = [...$('#fbTags').querySelectorAll('.chip[aria-pressed=true]')].map(b => b.textContent);
    try { await api(`/api/runs/${r.id}/feedback`, { method: 'POST', body: { tags, note: $('#fbNote').value } }); $('#fbMsg').textContent = 'Saved. Thanks!'; }
    catch (e) { $('#fbMsg').textContent = e.message; }
  };
}
function note(html) { $('#exportMsg').innerHTML = html; $('#exportMsg').hidden = false; }
function alertBox(msg) { note(esc(msg)); if (!$('#setup').hidden) $('#cacheLine').textContent = msg; }

$('#amazonBtn').addEventListener('click', async e => {
  e.preventDefault();
  const f = await api(`/api/runs/${run.id}/amazon.csv`).catch(err => (note(esc(err.message)), null));
  if (!f) return;
  download(f.name, 'text/csv;charset=utf-8', f.text);
  note(
  'CSV downloading. To put it in Amazon Music: open <a href="https://soundiiz.com" target="_blank" rel="noopener">Soundiiz</a> or ' +
  '<a href="https://www.tunemymusic.com" target="_blank" rel="noopener">TuneMyMusic</a>, choose "file / CSV" as the source and Amazon Music as the destination. ' +
  'The ISRC column makes the matches exact.');
});

async function copyText(text, done = 'Copied.') {
  try { await navigator.clipboard.writeText(text); return done; }
  catch {
    // Plain-http Wi-Fi mode has no Clipboard API; the old textarea route still works on phones.
    const ta = Object.assign(document.createElement('textarea'), { value: text });
    document.body.append(ta); ta.select();
    const ok = document.execCommand('copy'); ta.remove();
    return ok ? done : null;
  }
}
const listText = list => list.map((t, i) => `${i + 1}. ${t.artist} – ${t.title}`).join('\n');
$('#copyBtn').onclick = async () => note(await copyText(listText(run.playlist)) ?? 'Copy failed; select the list and copy it manually.');

// ---------- 10 more songs (web 2.8) ----------
$('#moreBtn').onclick = async () => {
  $('#moreBtn').disabled = true;
  try {
    const r = await api(`/api/runs/${run.id}/more`, { method: 'POST', body: { count: 10 } });
    renderResult(r);
    note(r.added === 0 ? 'No more songs fit this run. A new run finds fresh ones.'
      : `Added ${r.added} songs at the end.${r.youTubeLeft > 0 ? ' Tap <b>Finish YouTube playlist</b> to add them to your YouTube copy too.' : ''}`);
    $('#tracks li:nth-last-child(' + Math.max(1, r.added) + ')')?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  } catch (e) { note(esc(e.message)); }
  finally { $('#moreBtn').disabled = false; }
};

// ---------- hear a playlist song (web 2.8) ----------
let pv = null;   // { btn, src }
function stopPreview() {
  if (!pv) return;
  try { pv.src?.stop(); } catch { /* already ended */ }
  pv.btn.textContent = 'Play'; pv.btn.classList.remove('on'); pv = null;
}
async function preview(btn) {
  const same = pv?.btn === btn;
  stopPreview();
  if (same) return;   // second tap stops it
  const mine = pv = { btn, src: null };
  btn.textContent = '…'; btn.classList.add('on');
  try {
    const a = audio(); a.resume();
    const r = await api(`/api/preview/${encodeURIComponent(btn.dataset.k)}`, { method: 'POST', body: { country: settings.country } });
    const buf = await a.decodeAudioData(await clipBuffer(r.clipUrl));
    if (pv !== mine) return;   // another song was tapped meanwhile
    const src = a.createBufferSource(); src.buffer = buf; src.connect(a.destination);
    // Start a little before the hook, so the song is recognisable at once.
    src.start(0, Math.max(0, Math.min((r.offset ?? 0) - 2, buf.duration - 5)));
    src.onended = () => { if (pv === mine) stopPreview(); };
    mine.src = src; btn.textContent = 'Stop';
  } catch (e) { if (pv === mine) { stopPreview(); btn.textContent = 'No preview'; btn.disabled = true; } }
}

// ---------- share a playlist as a link (web 2.7) ----------
$('#shareBtn').onclick = async () => {
  // "Me" is the default profile name: it means nothing to whoever opens the link.
  const names = (run.names ?? []).filter(n => n && n !== 'Me'), by = names.length ? names.join(' & ') : null;
  const d = new Date(run.startedAt), at = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const url = location.origin + location.pathname + await encodeShare({ title: names.length === 2 ? `${by}: our HookMe mix` : by ? `${by}'s HookMe mix` : 'A HookMe mix', by, mood: run.mood,
    at, songs: run.playlist.map(t => ({ artist: t.artist, title: t.title, artistId: t.artistId })) });
  const text = `${run.playlist.length} songs HookMe picked from ${run.votes} gut calls`;
  if (touch && navigator.share) { try { await navigator.share({ title: 'HookMe playlist', text, url }); return; } catch (e) { if (e?.name === 'AbortError') return; } }
  const copied = await copyText(url, 'Link copied. Anyone who opens it sees the list (it lives in the link itself; nothing is uploaded).');
  note(copied ? esc(copied) : `Copy this link: <input class="shareUrl" readonly value="${esc(url)}" onfocus="this.select()">`);
};
let shared = null;
async function openShared() {
  shared = await decodeShare(location.hash);
  if (!shared) { show('setup'); $('#setupMsg').textContent = "That shared link is damaged or incomplete, so it couldn't be opened."; $('#setupMsg').hidden = false; return false; }
  const when = shared.at ? new Date(shared.at + 'T12:00:00').toLocaleDateString() : '';
  $('#sharedFrom').textContent = shared.by ? `${shared.by} shared a playlist` : 'A shared playlist';
  $('#sharedTitle').textContent = shared.title;
  $('#sharedMeta').textContent = `${shared.songs.length} songs${when ? `, picked ${when}` : ''} with HookMe: rate a few seconds of each song by gut, get a playlist.`;
  const seeds = shareSeeds(shared.songs, 5);
  $('#sharedHow').textContent = seeds.length ? `Find my own version starts your next run near ${seeds.slice(0, 3).map(a => a.name).join(', ')}${seeds.length > 3 ? ' and others' : ''}, then follows your own votes.` : '';
  $('#sharedStart').hidden = !seeds.length;
  const q = t => encodeURIComponent(`${t.artist} ${t.title}`);
  $('#sharedTracks').innerHTML = shared.songs.map(t => `<li><div><b>${esc(t.title)}</b> — ${esc(t.artist)}</div>
    <div class="links"><a href="https://www.youtube.com/results?search_query=${q(t)}%20official" target="_blank" rel="noopener">YouTube</a><a href="https://music.amazon.com/search/${q(t)}" target="_blank" rel="noopener">Amazon</a></div></li>`).join('');
  show('shared');
  return true;
}
$('#sharedCopy').onclick = async () => { const r = await copyText(listText(shared.songs)); $('#sharedHow').textContent = r ?? 'Copy failed; select the list and copy it manually.'; };
$('#sharedStart').onclick = async () => {
  const seeds = shareSeeds(shared.songs, 5);
  settings.seedArtists = seeds;
  clearTimeout(saveTimer);
  try { Object.assign(profile(p1()), await api(`/api/profiles/${encodeURIComponent(p1())}/settings`, { method: 'PUT', body: settings })); } catch (e) { alertBox(e.message); return; }
  renderSeeds(); show('setup');
  $('#setupMsg').textContent = `Your next run starts near ${seeds.slice(0, 3).map(a => a.name).join(', ')}. Change them under Artists you like.`;
  $('#setupMsg').hidden = false;
};
addEventListener('hashchange', () => { if (location.hash.startsWith(SHARE_PREFIX) && engine) openShared(); });

// ---------- YouTube: Google sign-in in the page (1-hour token), export by the engine ----------
let gisP = null, ytToken = null;
function loadGis() {
  return gisP ??= new Promise((res, rej) => {
    const sc = Object.assign(document.createElement('script'), { src: 'https://accounts.google.com/gsi/client', async: true });
    sc.onload = res; sc.onerror = () => { gisP = null; rej(new Error("Couldn't load Google sign-in. Check the connection and try again.")); };
    document.head.append(sc);
  });
}
function ytSignIn(then) {
  // Must run straight from the tap, or the browser blocks Google's pop-up: the script is preloaded on the results screen.
  if (!window.google?.accounts?.oauth2) { loadGis().then(() => note('Google sign-in is ready. Tap the YouTube button again.')).catch(e => note(esc(e.message))); return; }
  google.accounts.oauth2.initTokenClient({
    client_id: state.youtube.clientId, scope: state.youtube.scope,
    callback: r => {
      if (r.error || !r.access_token) return note(`YouTube sign-in didn't finish (${esc(r.error ?? 'no token')}).`);
      ytToken = { token: r.access_token, until: Date.now() + (Number(r.expires_in || 3600) - 60) * 1000 };
      then();
    },
    error_callback: e => note(e?.type === 'popup_closed' ? "Sign-in window closed. Tap the button again when you're ready." : `Google sign-in failed: ${esc(e?.message ?? e?.type ?? 'unknown')}`),
  }).requestAccessToken();
}
// YouTube's quota resets at midnight Pacific; say when that is here.
function ytReset() {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', hour: 'numeric', minute: 'numeric', second: 'numeric', hourCycle: 'h23' })
    .formatToParts(new Date()).map(x => [x.type, +x.value]));
  const ms = ((24 - p.hour) * 3600 - p.minute * 60 - p.second) * 1000;
  return new Date(Date.now() + ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}
const ytLimitText = (est) => est.searches > est.left.searches
  ? ` YouTube lets this app look up ${est.left.searches > 0 ? `only ${est.left.searches} more songs` : 'no more songs'} today (100 a day), so some songs will wait: tap the button again after ${ytReset()} to finish this same playlist.`
  : '';
function ytButtonLabel() { $('#ytBtn').textContent = run?.youTubeLeft > 0 ? `Finish YouTube playlist (${run.youTubeLeft} to go)` : 'YouTube playlist'; }
async function ytRun(body) {
  note(body.fresh || !run.youTubeLeft ? 'Creating the playlist… about 20 seconds for 30 songs.' : 'Adding the rest of the songs…');
  $('#ytBtn').disabled = true;
  try {
    const res = await api(`/api/runs/${run.id}/youtube`, { method: 'POST', body: { ...body, token: ytToken.token } });
    run.youTubePlaylistUrl = res.playlistUrl; run.youTubeLeft = res.remaining;
    note(`Added ${res.added} song${res.added === 1 ? '' : 's'}. <a href="${esc(res.playlistUrl)}" target="_blank" rel="noopener">Open the playlist on YouTube</a>` +
      (res.remaining ? `<br>${res.remaining} still to add: YouTube's 100 song lookups for today are used up. Tap <b>Finish YouTube playlist</b> after ${ytReset()} to add them to the same playlist.` : '') +
      (res.notFound.length ? `<br>No official upload found for: ${esc(res.notFound.join('; '))}` : ''));
  } catch (err) { if (/expired/.test(err.message)) ytToken = null; if (/no longer on YouTube/.test(err.message)) { run.youTubeLeft = null; run.youTubePlaylistUrl = null; } note(esc(err.message)); }
  finally { $('#ytBtn').disabled = false; ytButtonLabel(); ytQueue(); }
}

// ---------- web 3.0: play on YouTube without saving, and auto-export ----------
// The queue link (watch_videos) plays the songs already matched to an official upload; it costs no quota and needs no
// sign-in. "Find" looks up the rest (searches only, 100 a day) and needs the YouTube setup.
async function ytQueue() {
  if (!run) return;
  const q = await api(`/api/runs/${run.id}/youtube/queue`).catch(() => null);
  const canFind = !!state?.youtube?.hasClient && q?.unmatched > 0;
  $('#ytPlay').hidden = !q?.url;
  if (q?.url) { $('#ytPlay').href = q.url; $('#ytPlay').textContent = `Play on YouTube (${q.songs})`; }
  $('#ytFind').hidden = !canFind;
  $('#ytFind').textContent = q?.url ? `Find ${q.unmatched} more on YouTube` : 'Play on YouTube';
}
async function ytFindRun() {
  $('#ytFind').disabled = true;
  note('Looking the songs up on YouTube… nothing is saved to your account.');
  try {
    const r = await api(`/api/runs/${run.id}/youtube/match`, { method: 'POST', body: { token: ytToken.token } });
    note(`${r.songs} song${r.songs === 1 ? '' : 's'} ready to play. Tap <b>Play on YouTube</b>.` + (r.unmatched ? ` ${r.unmatched} more wait for tomorrow's lookups (after ${ytReset()}).` : '')
      + (r.noOfficial ? ` ${r.noOfficial} have no official upload.` : ''));
  } catch (err) { if (/expired/.test(err.message)) ytToken = null; note(esc(err.message)); }
  finally { $('#ytFind').disabled = false; ytQueue(); }
}
$('#ytFind').onclick = () => {
  if (ytToken && ytToken.until > Date.now()) ytFindRun(); else ytSignIn(ytFindRun);
};
// Auto-export: right after a run, while this page holds a Google sign-in (pop-ups need a tap, so not before the first).
function ytAuto() {
  if (run.youTubePlaylistUrl) return;
  if (ytToken && ytToken.until > Date.now()) ytRun({});
  else note('Tap <b>YouTube playlist</b> to sign in. For the next hour, each new playlist then goes to YouTube by itself.');
}
async function ytExportForm() {
  if (state?.youtube?.auto && !run.youTubePlaylistUrl) return ytRun({});   // auto-export on: default name, no form
  const fresh = !!run.youTubePlaylistUrl && !(run.youTubeLeft > 0);
  if (!fresh && run.youTubeLeft > 0) {   // finishing a playlist an earlier export started: no new name needed
    const est = await api(`/api/runs/${run.id}/youtube/estimate`);
    if (est.searches > 0 && est.left.searches < 1) { note(`YouTube's song lookups for today are used up. Tap again after ${ytReset()} to finish the playlist.`); return; }
    return ytRun({});
  }
  const est = await api(`/api/runs/${run.id}/youtube/estimate${fresh ? '?fresh=1' : ''}`);
  const d = new Date(run.startedAt);
  note(`${fresh ? `Already on YouTube: <a href="${esc(run.youTubePlaylistUrl)}" target="_blank" rel="noopener">open it</a>. Or make another copy:` : ''}
    <form id="ytForm" class="ytForm"><label for="ytTitle">Playlist name</label>
    <div class="row inline"><input id="ytTitle" maxlength="150" value="${esc(`HookMe ${d.toLocaleDateString()}`)}"><button>Create</button></div>
    <span class="muted">Private playlist. ${est.searches ? `Looks up ${est.searches} song${est.searches === 1 ? '' : 's'} on YouTube; the rest are known from earlier playlists.` : 'Every song is known from earlier playlists.'}${ytLimitText(est)}</span></form>`);
  $('#ytTitle').focus();
  $('#ytForm').onsubmit = e => { e.preventDefault(); ytRun({ title: $('#ytTitle').value, fresh }); };
}
$('#ytBtn').onclick = () => {
  if (!state.youtube?.hasClient) { note('Set up YouTube once: <b>New run → YouTube</b> has a 10-minute guide. After that this button makes the playlist.'); return; }
  if (ytToken && ytToken.until > Date.now()) ytExportForm().catch(e => note(esc(e.message)));
  else ytSignIn(() => ytExportForm().catch(e => note(esc(e.message))));
};
$('#ytAuto').onchange = async () => {
  try { await api('/api/youtube/auto', { method: 'PUT', body: { on: $('#ytAuto').checked } }); await refreshState(); }
  catch (err) { $('#ytClientMsg').textContent = err.message; }
};
$('#ytClientForm').onsubmit = async e => {
  e.preventDefault();
  try {
    const r = await api('/api/youtube/client', { method: 'PUT', body: { clientId: $('#ytClientId').value } });
    $('#ytClientMsg').textContent = r.clientId ? 'Saved. Make a playlist, then tap YouTube playlist on the results screen.' : 'Removed.';
    ytToken = null; await refreshState();
  } catch (err) { $('#ytClientMsg').textContent = err.message; }
};

// ---------- taste ----------
async function loadTaste() {
  const pid = p1() || state.profiles[0].id, t = await api(`/api/taste/${encodeURIComponent(pid)}`);
  $('#tasteTitle').textContent = state.profiles.length > 1 ? `What HookMe has learned about ${t.name}` : 'What HookMe has learned';
  $('#tasteMeta').textContent = t.votes ? `From ${t.votes} gut calls.` : 'Nothing yet. Every vote teaches it something.';
  const bar = g => `<li><span class="name">${esc(g.name)}</span><span class="bar"><i style="width:${Math.round(g.mean * 100)}%"></i></span><span class="pct">${Math.round(g.mean * 100)}%</span>`;
  const liked = t.genres.filter(g => g.state === 'loved' || (g.state === 'neutral' && g.mean >= 0.5));
  $('#tasteLoved').innerHTML = liked.map(g => bar(g) + '</li>').join('') || '<li class="muted">No clear favourites yet.</li>';
  const low = t.genres.filter(g => g.state === 'disliked' || g.state === 'killed').reverse();
  $('#tasteDisliked').innerHTML = low.map(g => bar(g) + `<button class="link chance" data-g="${g.id}">Give it another chance</button></li>`).join('')
    || '<li class="muted">Nothing turned down. Genres you set to "never" stay in Genres.</li>';
  $('#tasteDisliked').querySelectorAll('.chance').forEach(b => b.onclick = async () => {
    await api(`/api/taste/${encodeURIComponent(pid)}/forgive`, { method: 'POST', body: { genre: +b.dataset.g } });
    warm = null; loadTaste();
  });
  $('#tasteArtists').innerHTML = t.artists.map(a => `<span>${esc(a.name)}</span>`).join('') || '<span class="muted">Love a few songs and they show up here.</span>';
  const max = Math.max(1, ...t.runs.map(r => r.votes));
  $('#tasteRuns').innerHTML = t.runs.map(r => `<li title="${r.likes} of ${r.votes} liked"><span class="date">${new Date(r.startedAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}</span>
    <span class="bar"><i style="width:${100 * r.votes / max}%"><b style="width:${r.votes ? 100 * r.likes / r.votes : 0}%"></b></i></span><span class="pct">${r.likes}/${r.votes}</span></li>`).join('')
    || '<li class="muted">No runs yet.</li>';
}

// ---------- history ----------
async function loadHistory() {
  renderDiagSummary();
  const runs = await api('/api/runs');
  $('#runs').innerHTML = runs.map(r => `<li><button data-r="${esc(r.id)}">${new Date(r.startedAt).toLocaleString()}</button>
    <span class="muted"> · ${r.votes} votes · ${r.tracks} songs${r.youTubePlaylistUrl ? ' · on YouTube' : ''}</span></li>`).join('')
    || '<li class="muted">No runs yet.</li>';
  $('#runs').querySelectorAll('button').forEach(b => b.onclick = async () => { renderResult(await api(`/api/runs/${b.dataset.r}`)); show('result'); });
}

// ---------- diagnostics summary (web 3.0): the lab report's essentials, in the page ----------
let diagText = '';
async function renderDiagSummary() {
  const d = await api('/api/diagnostics/summary').catch(() => null);
  if (!d || !d.sessions) { $('#diagSum').hidden = true; return; }
  const P = x => (x == null ? '–' : `${Math.round(x * 100)}%`);
  $('#dLike').textContent = P(d.likeRate);
  $('#dModel').textContent = d.model.n >= 10 ? P(d.model.auc) : '–';
  $('#dFirst').textContent = d.firstSampleMs == null ? '–' : `${(d.firstSampleMs / 1000).toFixed(1)}s`;
  $('#dVerdict').textContent = `${d.verdict}${d.likeRateEarlier != null ? ` Earlier runs: ${P(d.likeRateEarlier)} liked.` : ''} (Model accuracy: 50% = guessing.)`;
  $('#dModes').innerHTML = d.byMode.filter(m => m.n >= 3).map(m => `<li><span class="name">${esc(m.mode)}</span><span class="bar"><i style="width:${Math.round(100 * m.rate)}%"></i></span><span class="muted">${m.pos}/${m.n}</span></li>`).join('');
  $('#dProblems').hidden = !d.problems.length;
  $('#dProblems').textContent = d.problems.length ? `Problems seen: ${d.problems.slice(0, 3).map(p => `${p.msg} (×${p.n})`).join('; ')}` : '';
  diagText = d.text;
  $('#diagSum').hidden = false;
}
$('#diagCopy').onclick = async () => { $('#diagCopy').textContent = await copyText(diagText, 'Copied. Paste it into a message.') ?? 'Copy failed'; setTimeout(() => $('#diagCopy').textContent = 'Copy this summary', 2500); };

// ---------- your data: backup and import ----------
$('#backupBtn').onclick = async () => {
  try { const f = await api('/api/backup'); download(f.name, f.type, f.text); $('#dataMsg').textContent = `Saved ${f.name}.`; }
  catch (e) { $('#dataMsg').textContent = e.message; }
};
$('#importBtn').onclick = () => $('#importFile').click();
$('#importFile').onchange = async () => {
  const picked = [...$('#importFile').files];
  $('#importFile').value = '';
  if (!picked.length) return;
  $('#dataMsg').textContent = 'Loading…';
  try {
    const files = await Promise.all(picked.map(async f => ({ name: f.name, text: await f.text() })));
    const r = await api('/api/import', { method: 'POST', body: { files } });
    $('#dataMsg').textContent = `Added ${r.runs} runs with ${r.votes} votes, ${r.tracks} songs${r.profiles ? `, ${r.profiles} people` : ''}. Your taste profile was rebuilt from all votes.` +
      (r.skipped.length ? ` Skipped: ${r.skipped.join(', ')}.` : '');
    await refreshState(); renderProfiles(); renderSettings(); warm = null; warmSoon(0);
  } catch (e) { $('#dataMsg').textContent = e.message; }
};

document.querySelectorAll('.diagBtn').forEach(b => b.onclick = async () => {
  await engineReady;
  await engine.store.saveAll();
  const d = new Date(), pad = n => String(n).padStart(2, '0');
  download(`hookme-trace-${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}.jsonl`, 'application/x-ndjson', engine.store.logs.join('\n') + '\n');
});

// Leaving or backgrounding the page (phones kill background tabs): write pending changes now.
addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') engine?.store.saveAll(); });
addEventListener('pagehide', () => engine?.store.saveAll());

// ---------- installable app: the shell is cached on the device (sw.js); updates apply on the setup screen ----------
let swReg = null;
const hadController = !!navigator.serviceWorker?.controller;
function applyUpdate() {
  if (swReg?.waiting && (!session || finishing) && !$('#setup').hidden) swReg.waiting.postMessage('activate');
}
if ('serviceWorker' in navigator && !DEMO_NO_SW) {
  navigator.serviceWorker.register('sw.js').then(reg => {
    swReg = reg;
    reg.addEventListener('updatefound', () => reg.installing?.addEventListener('statechange', applyUpdate));
    applyUpdate();
    setInterval(() => reg.update().catch(() => {}), 30 * 60 * 1000);
  }).catch(e => clog('error', `service worker: ${e.message}`));
  let reloading = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (hadController && !reloading) { reloading = true; location.reload(); }   // a new version took over: load it
  });
}

window.__gutcheck = () => ({ done, planned: session?.planned, queued: queue.length, loading });  // debugging aid

// ---------- boot ----------
(async () => {
  try { await engineReady; }
  catch (e) { $('#cacheLine').textContent = `HookMe can't start here: ${e.message}. It needs a browser with IndexedDB (not a private window).`; return; }
  navigator.storage?.persist?.().catch(() => {});   // ask the browser not to clear the clip cache under pressure
  await refreshState();
  renderProfiles(); renderMoods(); renderSettings();
  if (location.hash.startsWith(SHARE_PREFIX)) await openShared();
  genres = await api('/api/genres').catch(() => []);
  { const m = location.hash.match(/^#room=([A-Za-z0-9]{6})$/); if (m) roomScreen(normCode(m[1])); }
  syncView = await api('/api/sync').catch(() => ({ on: false })); renderSync();
  if (location.hash.startsWith(SYNC_PREFIX)) syncOffer(location.hash.slice(SYNC_PREFIX.length)); else syncSoon(2000);
  renderGenres();
  warmSoon(0);
  // Until there is something to preload (first run: the cache is still filling), keep trying.
  setInterval(() => { if (!$('#setup').hidden) { refreshState(); if (!warm && state?.cache?.ready >= 2) warmSoon(0); } }, 5000);
  analysisLoop();
  renderCalibration();
})();
