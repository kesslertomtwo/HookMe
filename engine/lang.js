// Port of lab/src/HookMe/Lang.cs: guesses a song's language from title + album text.
// Strong on titles with real words or a non-Latin script, "?" on one-word or invented titles.

export const UNKNOWN = '?';

export const KNOWN = [
  ['en', 'English'], ['es', 'Spanish'], ['pt', 'Portuguese'], ['fr', 'French'], ['de', 'German'], ['it', 'Italian'],
  ['ko', 'Korean'], ['ja', 'Japanese'], ['zh', 'Chinese'], ['hi', 'Hindi'], ['ar', 'Arabic'], ['ru', 'Russian'],
].map(([code, name]) => ({ code, name }));

const LISTS = {
  en: "the you i i'm im my your love and of to in it is are we all on for be don't dont can't cant won't wont night heart girl boy like what when time never forever with this that just feel want need know got gonna wanna baby yeah tonight down up out over back way life world dance little stay go let",
  es: 'el los las del que y con por para una sin yo lo se es más mas qué que cómo como quiero noche vida bailar mujer corazón corazon amor contigo nada todo siempre otra vez hoy dime solo sólo ella pero cuando donde dónde mis tus nos muy bien mal tengo eres estoy esta está te mi un la de en tu no me sé verano ti',
  pt: 'não nao você voce eu meu minha coração coracao saudade com pra do da um uma ela ele mais seu sua tudo nada quando onde agora também vai sou está te mi de tu no me',
  fr: "le les des du je et est pas mon ma toi moi avec pour dans qui suis c'est nous vous une la de en tu sur ce ne plus",
  de: 'der die das und ich du nicht mein dein mit ist ein eine sie wir auf für fur zu es liebe herz nacht',
  it: 'il che non sono mio mia con per una amore cuore della ti voglio sei la di un mi notte',
};

// word -> languages it belongs to; a shared word ("la", "de") counts fractionally for each.
const WORD_LANGS = new Map();
for (const [lang, words] of Object.entries(LISTS))
  for (const w of words.split(' ').filter(Boolean)) {
    const l = WORD_LANGS.get(w) ?? [];
    if (!l.includes(lang)) l.push(lang);
    WORD_LANGS.set(w, l);
  }

const SEPARATORS = /[ ,.!?()[\]\-/":;&¿¡]+/;
const CHAR_SCORES = {
  'ñ': [['es', 2]], '¿': [['es', 2]], '¡': [['es', 2]], 'ã': [['pt', 2]], 'õ': [['pt', 2]], 'ç': [['pt', 1], ['fr', 1]],
  'ß': [['de', 2]], 'ä': [['de', 2]], 'ö': [['de', 2]], 'ü': [['de', 1]],
  'è': [['fr', 1]], 'ê': [['fr', 1]], 'â': [['fr', 1]], 'î': [['fr', 1]], 'ô': [['fr', 1]], 'œ': [['fr', 1]], 'ù': [['fr', 1]],
  'à': [['fr', 0.5], ['it', 0.5]], 'ì': [['it', 1]], 'ò': [['it', 1]],
  'á': [['es', 0.6], ['pt', 0.4]], 'í': [['es', 0.6], ['pt', 0.4]], 'ó': [['es', 0.6], ['pt', 0.4]], 'ú': [['es', 0.6], ['pt', 0.4]],
  'é': [['es', 0.4], ['pt', 0.3], ['fr', 0.3]],
};

/** Lowercase; drop featured-artist credits and version tags, which say nothing about the lyrics. */
function clean(s) {
  s = s.toLowerCase().replaceAll('’', "'");
  for (const cut of ['(feat', 'feat.', ' ft.', '(with ', '[feat']) {
    let i;
    while ((i = s.indexOf(cut)) >= 0) {
      const a = s.indexOf(')', i), b = s.indexOf(']', i);
      const end = a < 0 ? b : b < 0 ? a : Math.min(a, b);
      s = end < 0 ? s.slice(0, i) : s.slice(0, i) + s.slice(end + 1);
    }
  }
  return s.trim();
}

function script(text) {
  const counts = new Map();
  let kana = false;
  for (const ch of text) {
    const c = ch.codePointAt(0);
    const l = (c >= 0xAC00 && c <= 0xD7AF) || (c >= 0x1100 && c <= 0x11FF) || (c >= 0x3130 && c <= 0x318F) ? 'ko'
      : c >= 0x3040 && c <= 0x30FF ? 'ja' : c >= 0x4E00 && c <= 0x9FFF ? 'zh' : c >= 0x0900 && c <= 0x097F ? 'hi'
      : c >= 0x0600 && c <= 0x06FF ? 'ar' : c >= 0x0400 && c <= 0x04FF ? 'ru' : c >= 0x0E00 && c <= 0x0E7F ? 'th'
      : c >= 0x0590 && c <= 0x05FF ? 'he' : null;
    if (l === 'ja') kana = true;
    if (l) counts.set(l, (counts.get(l) ?? 0) + 1);
  }
  if (counts.size === 0) return null;
  if (kana) return 'ja';   // Japanese mixes kanji (CJK) with kana
  let best = null, n = -1;
  for (const [l, k] of counts) if (k > n) { best = l; n = k; }
  return best;
}

export function detect(title, album = '') {
  const text = clean(`${title ?? ''} ${album ?? ''}`);
  if (!text) return UNKNOWN;
  const sc = script(text);
  if (sc) return sc;
  const score = new Map();
  const add = (l, v) => score.set(l, (score.get(l) ?? 0) + v);
  for (const ch of text) for (const [l, v] of CHAR_SCORES[ch] ?? []) add(l, v);
  for (const w of text.split(SEPARATORS)) {
    if (!w) continue;
    const langs = WORD_LANGS.get(w);
    if (langs) for (const l of langs) add(l, 1 / langs.length);
  }
  if (score.size === 0) return UNKNOWN;
  const ranked = [...score].sort((a, b) => b[1] - a[1]);   // stable: insertion order breaks ties, like LINQ OrderBy
  const best = ranked[0][1], second = ranked.length > 1 ? ranked[1][1] : 0;
  return best >= 1 && best >= 1.5 * second ? ranked[0][0] : UNKNOWN;
}

/** Settings check: no languages chosen = everything allowed. */
export function allowed(lang, s) {
  if (!s.languages?.length) return true;
  return lang === UNKNOWN ? s.allowUnknownLanguage : s.languages.includes(lang);
}
