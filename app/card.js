// Match card (web 3.0): after a duo run, a 1080×1350 picture of the two listeners' match to share, drawn on a canvas
// in the app's riso-flyer look. The two ink discs overlap more the higher the match; the overlap is the overprint.
const INK = { stock: '#1E2A5E', stock2: '#26357A', pink: '#FF4FA3', sun: '#FFD23F', over: '#FF8C5A', paper: '#EEF0FA', mute: '#A3ADD9', pinkInk: '#3A0D24', sunInk: '#2A2100' };
const POSTER = '"Big Shoulders", Impact, "Arial Narrow", sans-serif';
const BODY = 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
export const CARD_W = 1080, CARD_H = 1350;

function fit(ctx, text, maxW) {
  if (ctx.measureText(text).width <= maxW) return text;
  let t = text;
  while (t.length > 1 && ctx.measureText(t + '…').width > maxW) t = t.slice(0, -1);
  return t.trimEnd() + '…';
}

/** Centre distance of the two discs: barely touching at 0 %, almost one disc at 100 %. */
export const discGap = (r, pct) => 2 * r * Math.max(0.2, 1 - 0.8 * Math.min(1, Math.max(0, pct / 100)));

/**
 * m: { names: [a, b], compatibility, bothLiked, previous?, sessions?, first?, songs: [{ title, artist }], date: Date, url }
 * Draws on canvas (sized to CARD_W × CARD_H). Fonts must be loaded first (see matchCardBlob).
 */
export function drawMatchCard(canvas, m) {
  canvas.width = CARD_W; canvas.height = CARD_H;
  const c = canvas.getContext('2d');
  c.fillStyle = INK.stock; c.fillRect(0, 0, CARD_W, CARD_H);
  // Halftone stock texture.
  c.fillStyle = INK.stock2;
  for (let y = 9; y < CARD_H; y += 18) for (let x = (y / 18) % 2 ? 18 : 9; x < CARD_W; x += 18) { c.beginPath(); c.arc(x, y, 2.2, 0, Math.PI * 2); c.fill(); }
  c.textBaseline = 'alphabetic';
  c.fillStyle = INK.sun; c.font = `800 54px ${POSTER}`; c.textAlign = 'left';
  c.fillText('HOOKME', 72, 108);
  c.fillStyle = INK.mute; c.font = `500 30px ${BODY}`; c.textAlign = 'right';
  c.fillText(m.date.toLocaleDateString([], { year: 'numeric', month: 'short', day: 'numeric' }), CARD_W - 72, 104);

  const r = 220, cy = 440, d = discGap(r, m.compatibility), ax = CARD_W / 2 - d / 2, bx = CARD_W / 2 + d / 2;
  const disc = (x, col, dx = 0, dy = 0) => { c.fillStyle = col; c.beginPath(); c.arc(x + dx, cy + dy, r, 0, Math.PI * 2); c.fill(); };
  disc(ax, INK.sun, 11, 7); disc(bx, INK.pink, 11, 7);          // off-register second ink under each disc
  disc(ax, INK.pink); disc(bx, INK.sun);
  c.save(); c.beginPath(); c.arc(ax, cy, r, 0, Math.PI * 2); c.clip(); disc(bx, INK.over); c.restore();   // the overprint
  // Names sit in each disc's own crescent, shrunk to fit; when the match is so high that the crescents are thin, they go
  // above the discs instead.
  c.textAlign = 'center';
  const room = d - 28, sizeFor = t => { for (let px = 64; px >= 40; px -= 4) { c.font = `800 ${px}px ${POSTER}`; if (c.measureText(t).width <= room) return px; } return 0; };
  const [na, nb] = m.names.map(n => String(n).toUpperCase());
  const pa = sizeFor(na), pb = sizeFor(nb);
  if (pa && pb) {
    const px = Math.min(pa, pb);
    c.font = `800 ${px}px ${POSTER}`;
    c.fillStyle = INK.pinkInk; c.fillText(na, ax - r + d / 2, cy + px * 0.33);
    c.fillStyle = INK.sunInk; c.fillText(nb, bx + r - d / 2, cy + px * 0.33);
  } else {
    c.font = `800 56px ${POSTER}`; c.fillStyle = INK.paper;
    c.fillText(fit(c, `${na} + ${nb}`, CARD_W - 160), CARD_W / 2, 178);
  }

  c.fillStyle = INK.sun; c.font = `800 250px ${POSTER}`;
  c.fillText(`${m.compatibility}%`, CARD_W / 2, 900);
  c.fillStyle = INK.paper; c.font = `800 84px ${POSTER}`;
  c.fillText('MATCH', CARD_W / 2, 990);
  const line = [`${m.bothLiked} song${m.bothLiked === 1 ? '' : 's'} we both liked`];
  if (m.previous != null) line.push(`${m.compatibility >= m.previous ? 'up' : 'down'} from ${m.previous}%`);
  c.fillStyle = INK.paper; c.font = `600 36px ${BODY}`;
  c.fillText(line.join(' · '), CARD_W / 2, 1056);

  c.textAlign = 'left'; c.font = `500 32px ${BODY}`;
  (m.songs ?? []).slice(0, 3).forEach((s, i) => {
    const y = 1130 + i * 48;
    c.fillStyle = INK.pink; c.font = `800 34px ${POSTER}`; c.fillText(String(i + 1), 120, y);
    c.fillStyle = INK.paper; c.font = `500 32px ${BODY}`; c.fillText(fit(c, `${s.title} — ${s.artist}`, CARD_W - 280), 168, y);
  });
  c.textAlign = 'center'; c.fillStyle = INK.mute; c.font = `500 28px ${BODY}`;
  c.fillText(fit(c, `Find your common music · ${m.url}`, CARD_W - 120), CARD_W / 2, CARD_H - 48);
  return canvas;
}

/** PNG of the card, after the poster font has loaded (the canvas can't wait for it by itself). */
export async function matchCardBlob(m, doc = document) {
  try { await doc.fonts.load(`800 100px "Big Shoulders"`); } catch { /* fallback font */ }
  const canvas = drawMatchCard(doc.createElement('canvas'), m);
  return new Promise((res, rej) => canvas.toBlob(b => (b ? res(b) : rej(new Error('Could not draw the card'))), 'image/png'));
}
