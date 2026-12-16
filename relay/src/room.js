// HookMe relay: one room = up to 5 people converging on music together (PLAN.md, stage 3).
// The relay only passes messages; the host's phone runs the algorithm. RoomCore is plain JS (no Cloudflare APIs), so
// node tests and the local test server use exactly the logic the Durable Object runs.
//
// Protocol (JSON text frames):
//   client → relay  {t:'hello', id, name}            first frame; id = the device's member id (survives reconnects)
//                   {t:'to', to: id | '*', data}     forwarded as {t:'msg', from, data} (never back to the sender)
//                   {t:'ping'}                       → {t:'pong'}
//   relay → client  {t:'welcome', you, host, members:[{id,name,online}]}
//                   {t:'members', host, members}     whenever someone joins, leaves or reconnects
//                   {t:'msg', from, data}
//                   {t:'error', code, msg}           codes: full, bad, unknown, rate, size, closed
// The first member to say hello is the host. A member who drops keeps their place (and the host their role) and can
// reconnect with the same id; a room ends 2 h after the last activity, and nothing is kept after that.
export const MAX_MEMBERS = 5;
export const MAX_FRAME = 600_000;          // taste data on join is ~100–300 KB
export const TTL_MS = 2 * 60 * 60 * 1000;
export const RATE = { perSec: 30, burst: 60 };
const ID = /^[A-Za-z0-9_-]{6,40}$/;

export const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';   // no 0/O, 1/I/L
export function newCode(rand = () => crypto.getRandomValues(new Uint32Array(1))[0] / 2 ** 32) {
  let c = ''; for (let i = 0; i < 6; i++) c += CODE_ALPHABET[Math.floor(rand() * CODE_ALPHABET.length)];
  return c;
}
export const validCode = c => typeof c === 'string' && c.length === 6 && [...c].every(x => CODE_ALPHABET.includes(x));

export class RoomCore {
  constructor(now = () => Date.now()) {
    this.now = now;
    this.members = new Map();   // id → { id, name, conn | null, tokens, at }
    this.host = null;
    this.last = now();
    this.closed = false;
  }

  get expired() { return this.now() - this.last > TTL_MS; }
  view() { return [...this.members.values()].map(m => ({ id: m.id, name: m.name, online: !!m.conn })); }
  #send(conn, obj) { try { conn.send(JSON.stringify(obj)); } catch { /* gone */ } }
  #broadcast(obj, except = null) { for (const m of this.members.values()) if (m.conn && m.conn !== except) this.#send(m.conn, obj); }
  #memberOf(conn) { for (const m of this.members.values()) if (m.conn === conn) return m; return null; }

  /** A text frame from a connection. Returns false when the connection should be closed. */
  receive(conn, text) {
    if (this.closed) { this.#send(conn, { t: 'error', code: 'closed', msg: 'This room has ended.' }); return false; }
    if (typeof text !== 'string' || text.length > MAX_FRAME) { this.#send(conn, { t: 'error', code: 'size', msg: 'Message too large.' }); return true; }
    let msg; try { msg = JSON.parse(text); } catch { this.#send(conn, { t: 'error', code: 'bad', msg: 'Not JSON.' }); return true; }
    const me = this.#memberOf(conn);
    if (!me) return this.#hello(conn, msg);
    if (!this.#allow(me)) { this.#send(conn, { t: 'error', code: 'rate', msg: 'Too many messages.' }); return true; }
    this.last = this.now();
    if (msg.t === 'ping') { this.#send(conn, { t: 'pong' }); return true; }
    if (msg.t === 'to') {
      const out = { t: 'msg', from: me.id, data: msg.data ?? null };
      if (msg.to === '*') this.#broadcast(out, conn);
      else { const m = this.members.get(msg.to); if (m?.conn) this.#send(m.conn, out); else this.#send(conn, { t: 'error', code: 'unknown', msg: 'That person is not here right now.', to: msg.to }); }
      return true;
    }
    this.#send(conn, { t: 'error', code: 'bad', msg: `Unknown message ${String(msg.t).slice(0, 20)}` });
    return true;
  }

  #hello(conn, msg) {
    if (msg?.t !== 'hello' || !ID.test(String(msg.id ?? ''))) { this.#send(conn, { t: 'error', code: 'bad', msg: 'Say hello first.' }); return false; }
    const name = String(msg.name ?? '').trim().slice(0, 40) || 'Guest';
    let m = this.members.get(msg.id);
    if (!m) {
      if (this.members.size >= MAX_MEMBERS) { this.#send(conn, { t: 'error', code: 'full', msg: `This room is full (${MAX_MEMBERS} people).` }); return false; }
      m = { id: msg.id, name, conn: null, tokens: RATE.burst, at: this.now() };
      this.members.set(m.id, m);
      this.host ??= m.id;
    } else if (m.conn && m.conn !== conn) {
      try { m.conn.close(4000, 'Replaced by a newer connection'); } catch {}
    }
    m.conn = conn; m.name = name; this.last = this.now();
    this.#send(conn, { t: 'welcome', you: m.id, host: this.host, members: this.view() });
    this.#broadcast({ t: 'members', host: this.host, members: this.view() }, conn);
    return true;
  }

  #allow(m) {
    const t = this.now();
    m.tokens = Math.min(RATE.burst, m.tokens + (t - m.at) / 1000 * RATE.perSec); m.at = t;
    if (m.tokens < 1) return false;
    m.tokens--; return true;
  }

  /** The connection closed (or errored). The member keeps their place for a reconnect. */
  drop(conn) {
    const m = this.#memberOf(conn);
    if (!m) return;
    m.conn = null;
    this.#broadcast({ t: 'members', host: this.host, members: this.view() });
  }

  /** Ends the room: everyone is told and disconnected, nothing is kept. */
  close(reason = 'This room has ended.') {
    this.closed = true;
    for (const m of this.members.values()) if (m.conn) { this.#send(m.conn, { t: 'error', code: 'closed', msg: reason }); try { m.conn.close(1000, 'ended'); } catch {} }
    this.members.clear();
  }
}
