// Relay client for rooms (web 3.2): one WebSocket to the HookMe relay, reconnecting with the same member id.
// Protocol: relay/src/room.js. Room-level messages travel inside {t:'to', data} as { k: kind, ... }.
export const RELAY = new URLSearchParams(location.search).get('relay') ?? 'https://hookme-relay.kessler-tom-two.workers.dev';

/** This device's member id (stable, so a reconnect keeps your place). */
export function memberId() {
  let id = null;
  try { id = localStorage.getItem('hookme.member'); } catch { /* private mode */ }
  if (!id) {
    id = 'm' + Array.from(crypto.getRandomValues(new Uint8Array(9)), b => (b % 36).toString(36)).join('');
    try { localStorage.setItem('hookme.member', id); } catch {}
  }
  return id;
}

export async function createRoom() {
  const r = await fetch(`${RELAY}/rooms`, { method: 'POST' }).catch(() => null);
  if (!r?.ok) throw new Error("Couldn't reach the HookMe relay. Check the connection and try again.");
  return (await r.json()).code;
}
export async function roomExists(code) {
  const r = await fetch(`${RELAY}/rooms/${encodeURIComponent(code)}`).catch(() => null);
  if (!r) throw new Error("Couldn't reach the HookMe relay. Check the connection and try again.");
  return r.ok;
}
export const normCode = c => String(c ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);

export class RoomClient {
  /** handlers: { onWelcome(w), onMembers(m), onMessage(from, data), onError(e), onState(text) } */
  constructor(code, name, handlers) {
    this.code = code; this.name = name; this.h = handlers; this.id = memberId();
    this.host = null; this.members = []; this.ws = null; this.closed = false; this.tries = 0; this.outbox = [];
  }
  get isHost() { return this.host === this.id; }
  connect() {
    if (this.closed) return;
    const ws = new WebSocket(`${RELAY.replace(/^http/, 'ws')}/rooms/${this.code}/ws`);
    this.ws = ws;
    ws.onopen = () => { this.tries = 0; ws.send(JSON.stringify({ t: 'hello', id: this.id, name: this.name })); };
    ws.onmessage = e => {
      let m; try { m = JSON.parse(e.data); } catch { return; }
      if (m.t === 'welcome') {
        this.host = m.host; this.members = m.members; this.h.onState?.('connected');
        for (const x of this.outbox.splice(0)) this.#raw(x);
        this.h.onWelcome?.(m);
      } else if (m.t === 'members') { this.host = m.host; this.members = m.members; this.h.onMembers?.(m); }
      else if (m.t === 'msg') this.h.onMessage?.(m.from, m.data);
      else if (m.t === 'error') { this.h.onError?.(m); if (['full', 'closed'].includes(m.code)) this.close(); }
    };
    ws.onclose = () => {
      if (this.closed) return;
      this.h.onState?.('reconnecting');
      const wait = Math.min(10000, 500 * 2 ** this.tries++);
      setTimeout(() => this.connect(), wait);
    };
    this.ping ??= setInterval(() => this.#raw({ t: 'ping' }), 25000);
  }
  #raw(obj) { if (this.ws?.readyState === 1) this.ws.send(JSON.stringify(obj)); else if (obj.t !== 'ping') this.outbox.push(obj); }
  send(to, data) { this.#raw({ t: 'to', to, data }); }
  toAll(data) { this.send('*', data); }
  close() { this.closed = true; clearInterval(this.ping); try { this.ws?.close(1000, 'bye'); } catch {} }
}
