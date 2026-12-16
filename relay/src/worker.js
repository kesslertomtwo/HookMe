// Cloudflare Worker + Durable Object for HookMe rooms. Deployed by .github/workflows/relay.yml (wrangler).
//   POST /rooms               → { code }   a new room (6 characters)
//   GET  /rooms/{code}        → { exists, members }
//   GET  /rooms/{code}/ws     → WebSocket (Upgrade), protocol in room.js
// Only the app's origin may connect (ALLOWED_ORIGINS in wrangler.toml; localhost for development).
import { RoomCore, newCode, validCode, TTL_MS } from './room.js';
import { SyncCore, BOX_ID, BOX_TTL_MS } from './sync.js';

const json = (obj, status, cors) => new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json', ...cors } });

export default {
  async fetch(req, env) {
    const url = new URL(req.url), origin = req.headers.get('Origin') ?? '';
    const allowed = (env.ALLOWED_ORIGINS ?? '').split(',').map(s => s.trim()).filter(Boolean);
    const ok = allowed.includes(origin) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
    const cors = ok ? { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Methods': 'GET,POST', 'Access-Control-Allow-Headers': 'content-type', Vary: 'Origin' } : {};
    if (req.method === 'OPTIONS') return new Response(null, { status: ok ? 204 : 403, headers: cors });
    if (url.pathname === '/' || url.pathname === '/health') return json({ ok: true, service: 'hookme-relay' }, 200, cors);
    if (!ok) return json({ error: 'origin not allowed' }, 403, cors);
    if (url.pathname === '/rooms' && req.method === 'POST') {
      for (let i = 0; i < 5; i++) {
        const code = newCode(), stub = env.ROOMS.get(env.ROOMS.idFromName(code));
        const r = await stub.fetch('https://room/init', { method: 'POST' });
        if (r.status === 201) return json({ code }, 201, cors);
      }
      return json({ error: 'could not make a room, try again' }, 503, cors);
    }
    const sm = url.pathname.match(/^\/sync\/([0-9a-f]{32})$/);
    if (sm && BOX_ID.test(sm[1])) {
      const stub = env.SYNCS.get(env.SYNCS.idFromName(sm[1]));
      const r = await stub.fetch(`https://box/${req.method === 'POST' ? 'append' : 'list'}${url.search}`, { method: req.method, body: req.method === 'POST' ? await req.text() : undefined });
      return new Response(r.body, { status: r.status, headers: { 'Content-Type': 'application/json', ...cors } });
    }
    const m = url.pathname.match(/^\/rooms\/([A-Z0-9]{6})(\/ws)?$/);
    if (!m || !validCode(m[1])) return json({ error: 'not found' }, 404, cors);
    const stub = env.ROOMS.get(env.ROOMS.idFromName(m[1]));
    if (m[2]) {
      if (req.headers.get('Upgrade') !== 'websocket') return json({ error: 'expected a WebSocket' }, 426, cors);
      return stub.fetch('https://room/ws', { headers: req.headers });
    }
    const r = await stub.fetch('https://room/info');
    return json(await r.json(), r.status, cors);
  },
};

export class Room {
  constructor(state) { this.state = state; this.core = new RoomCore(); this.created = null; }

  async #load() { this.created ??= (await this.state.storage.get('created')) ?? 0; }

  async fetch(req) {
    const path = new URL(req.url).pathname;
    await this.#load();
    if (path === '/init') {
      if (this.created) return new Response('taken', { status: 409 });
      this.created = Date.now();
      await this.state.storage.put('created', this.created);
      await this.state.storage.setAlarm(Date.now() + TTL_MS);
      return new Response('ok', { status: 201 });
    }
    if (!this.created || this.core.closed) return Response.json({ exists: false }, { status: 404 });
    if (path === '/info') return Response.json({ exists: true, members: this.core.view().length });
    if (path === '/ws') {
      const { 0: client, 1: server } = new WebSocketPair();
      server.accept();
      server.addEventListener('message', e => { if (!this.core.receive(server, typeof e.data === 'string' ? e.data : '')) try { server.close(4001, 'refused'); } catch {} this.#touch(); });
      const gone = () => this.core.drop(server);
      server.addEventListener('close', gone); server.addEventListener('error', gone);
      return new Response(null, { status: 101, webSocket: client });
    }
    return new Response('not found', { status: 404 });
  }

  #touch() {
    const t = Date.now();
    if (t - (this._alarmSet ?? 0) > 60_000) { this._alarmSet = t; this.state.storage.setAlarm(t + TTL_MS); }
  }

  /** 2 h after the last activity: everyone out, storage wiped. */
  async alarm() {
    if (!this.core.expired && this.core.members.size) { await this.state.storage.setAlarm(this.core.last + TTL_MS); return; }
    this.core.close('This room expired after 2 hours without activity.');
    await this.state.storage.deleteAll();
    this.created = 0;
  }
}

/** A sync box (SQLite-backed Durable Object): the encrypted change log of one person's devices. */
export class SyncBox {
  constructor(state) {
    this.state = state;
    const sql = state.storage.sql;
    sql.exec('CREATE TABLE IF NOT EXISTS entries (seq INTEGER PRIMARY KEY AUTOINCREMENT, device TEXT, at INTEGER, blob TEXT)');
    this.core = new SyncCore({
      append: async (device, at, blob) => { sql.exec('INSERT INTO entries (device, at, blob) VALUES (?, ?, ?)', device, at, blob); return sql.exec('SELECT last_insert_rowid() AS s').one().s; },
      after: async (seq, maxBytes) => {
        const out = []; let b = 0;
        for (const r of sql.exec('SELECT seq, device, at, blob FROM entries WHERE seq > ? ORDER BY seq', seq)) { out.push(r); b += r.blob.length; if (b > maxBytes) break; }
        return out;
      },
      bytes: async () => sql.exec('SELECT COALESCE(SUM(LENGTH(blob)), 0) AS b FROM entries').one().b,
    });
  }
  async fetch(req) {
    const url = new URL(req.url);
    let status, body;
    if (url.pathname === '/append') {
      let j = null; try { j = JSON.parse(await req.text()); } catch {}
      [status, body] = await this.core.append(j);
      if (status === 201) await this.state.storage.setAlarm(Date.now() + BOX_TTL_MS);
    } else [status, body] = await this.core.list(url.searchParams.get('after'));
    return Response.json(body, { status });
  }
  async alarm() { await this.state.storage.deleteAll(); }
}
