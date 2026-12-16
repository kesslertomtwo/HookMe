// HookMe sync boxes (web 3.3, menu item 14): one per person, shared by their devices. The box is an append-only log of
// change batches that the devices encrypt before sending (AES-GCM, key only in the sync link), so the relay stores
// bytes it can't read. Box id = a hash of the key. A box ends 180 days after the last write.
//   POST /sync/{id}            { device, blob }  → { seq }
//   GET  /sync/{id}?after=N    → { entries: [{ seq, device, at, blob }], more, last }
// SyncCore holds the rules; storage is an adapter: { append(device, at, blob) → seq, after(seq, maxBytes) → [entries], bytes() }.
export const BOX_ID = /^[0-9a-f]{32}$/;
export const MAX_BLOB = 1_000_000;          // one batch (base64 of gzip+AES of JSON)
export const MAX_BOX = 50_000_000;          // a few years of daily runs
export const PAGE_BYTES = 4_000_000;
export const BOX_TTL_MS = 180 * 24 * 3600 * 1000;
const DEVICE = /^[A-Za-z0-9_-]{6,40}$/;

export class SyncCore {
  constructor(storage, now = () => Date.now()) { this.st = storage; this.now = now; }
  async append(body) {
    if (!body || !DEVICE.test(String(body.device ?? ''))) return [400, { error: 'bad device' }];
    if (typeof body.blob !== 'string' || !body.blob || !/^[A-Za-z0-9+/=_-]+$/.test(body.blob)) return [400, { error: 'bad blob' }];
    if (body.blob.length > MAX_BLOB) return [413, { error: 'batch too large' }];
    if (await this.st.bytes() + body.blob.length > MAX_BOX) return [507, { error: 'this sync box is full' }];
    return [201, { seq: await this.st.append(body.device, this.now(), body.blob) }];
  }
  async list(after) {
    const a = Math.max(0, Math.floor(+after || 0));
    const rows = await this.st.after(a, PAGE_BYTES + 1);
    let bytes = 0, out = [];
    for (const r of rows) { if (out.length && bytes + r.blob.length > PAGE_BYTES) break; bytes += r.blob.length; out.push(r); }
    return [200, { entries: out, more: out.length < rows.length, last: out.at(-1)?.seq ?? a }];
  }
}

/** In-memory storage (dev server and tests). */
export function memoryBox() {
  const rows = [];
  return {
    rows,
    async append(device, at, blob) { const seq = rows.length + 1; rows.push({ seq, device, at, blob }); return seq; },
    async after(seq, maxBytes) { const out = []; let b = 0; for (const r of rows) if (r.seq > seq) { out.push(r); b += r.blob.length; if (b > maxBytes) break; } return out; },
    async bytes() { return rows.reduce((a, r) => a + r.blob.length, 0); },
  };
}
