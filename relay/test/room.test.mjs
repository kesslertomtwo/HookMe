// Relay logic (RoomCore) and the local relay over real WebSockets. Run: cd relay && npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RoomCore, MAX_MEMBERS, TTL_MS, newCode, validCode, CODE_ALPHABET } from '../src/room.js';
import { startRelay } from '../dev-server.mjs';

const conn = () => { const c = { out: [], closed: null, send: s => c.out.push(JSON.parse(s)), close: (code, why) => { c.closed = code; } }; return c; };
const last = c => c.out.at(-1);

test('codes: 6 characters from an alphabet without look-alikes', () => {
  for (let i = 0; i < 200; i++) { const c = newCode(); assert.ok(validCode(c), c); }
  assert.ok(!CODE_ALPHABET.includes('O') && !CODE_ALPHABET.includes('0') && !CODE_ALPHABET.includes('I') && !CODE_ALPHABET.includes('1'));
  assert.ok(!validCode('abcdef') && !validCode('ABCDE') && !validCode('ABCDE0'));
});

test('hello, host, forwarding to one or all, never back to the sender', () => {
  const room = new RoomCore(), a = conn(), b = conn(), c = conn();
  assert.equal(room.receive(a, JSON.stringify({ t: 'to', to: '*', data: 1 })), false, 'hello first');
  assert.ok(room.receive(a, JSON.stringify({ t: 'hello', id: 'host-1234', name: 'Tom' })));
  assert.deepEqual([last(a).t, last(a).you, last(a).host], ['welcome', 'host-1234', 'host-1234']);
  room.receive(b, JSON.stringify({ t: 'hello', id: 'maya-1234', name: '  Maya  ' }));
  assert.equal(last(a).t, 'members'); assert.deepEqual(last(a).members.map(m => m.name), ['Tom', 'Maya']);
  assert.equal(last(b).host, 'host-1234', 'the first in is the host');
  room.receive(c, JSON.stringify({ t: 'hello', id: 'sam-12345', name: '' }));
  assert.equal(last(c).members.at(-1).name, 'Guest');
  const nA = a.out.length;
  room.receive(a, JSON.stringify({ t: 'to', to: '*', data: { k: 'sample', i: 1 } }));
  assert.deepEqual(last(b), { t: 'msg', from: 'host-1234', data: { k: 'sample', i: 1 } });
  assert.deepEqual(last(c).data, { k: 'sample', i: 1 });
  assert.equal(a.out.length, nA, 'not echoed to the sender');
  room.receive(b, JSON.stringify({ t: 'to', to: 'host-1234', data: { k: 'vote', v: 'Love' } }));
  assert.deepEqual(last(a), { t: 'msg', from: 'maya-1234', data: { k: 'vote', v: 'Love' } });
  assert.notEqual(last(c).data?.k, 'vote', 'a direct message reaches only its addressee');
  room.receive(b, JSON.stringify({ t: 'to', to: 'nobody-123', data: 1 }));
  assert.equal(last(b).code, 'unknown');
  room.receive(b, JSON.stringify({ t: 'ping' })); assert.equal(last(b).t, 'pong');
  room.receive(b, 'not json'); assert.equal(last(b).code, 'bad');
});

test('room limits: five people, frame size, rate; drop and reconnect keep the place and the host role', () => {
  let now = 0;
  const room = new RoomCore(() => now), cs = [];
  for (let i = 0; i < MAX_MEMBERS; i++) { const c = conn(); cs.push(c); assert.ok(room.receive(c, JSON.stringify({ t: 'hello', id: `member-${i}`, name: `P${i}` }))); }
  const sixth = conn();
  assert.equal(room.receive(sixth, JSON.stringify({ t: 'hello', id: 'member-x', name: 'X' })), false);
  assert.equal(last(sixth).code, 'full');
  room.receive(cs[1], 'x'.repeat(700_000)); assert.equal(last(cs[1]).code, 'size');
  let refused = 0;
  for (let i = 0; i < 100; i++) { room.receive(cs[2], JSON.stringify({ t: 'ping' })); if (last(cs[2]).code === 'rate') refused++; }
  assert.ok(refused > 0, 'a flood is slowed down');
  now += 5000; room.receive(cs[2], JSON.stringify({ t: 'ping' })); assert.equal(last(cs[2]).t, 'pong', 'and recovers');
  room.drop(cs[0]);
  assert.equal(last(cs[1]).members.find(m => m.id === 'member-0').online, false);
  const back = conn();
  room.receive(back, JSON.stringify({ t: 'hello', id: 'member-0', name: 'P0' }));
  assert.equal(last(back).host, 'member-0', 'the host is still the host after reconnecting');
  assert.equal(room.members.size, MAX_MEMBERS);
  // A second tab with the same id replaces the first.
  const dup = conn();
  room.receive(dup, JSON.stringify({ t: 'hello', id: 'member-1', name: 'P1' }));
  assert.equal(cs[1].closed, 4000);
  assert.ok(!room.expired); now += TTL_MS + 1; assert.ok(room.expired);
  room.close('bye');
  assert.equal(last(dup).code, 'closed');
  assert.equal(room.receive(conn(), JSON.stringify({ t: 'hello', id: 'late-1234', name: 'L' })), false);
});

test('local relay: create a room over HTTP, two WebSocket clients talk through it, unknown rooms are refused', async () => {
  const r = await startRelay(0), base = `http://127.0.0.1:${r.port}`;
  try {
    const { code } = await (await fetch(`${base}/rooms`, { method: 'POST' })).json();
    assert.ok(validCode(code));
    assert.equal((await fetch(`${base}/rooms/${code}`)).status, 200);
    assert.equal((await fetch(`${base}/rooms/ZZZZZZ`)).status, 404);
    const open = id => new Promise((res, rej) => {
      const ws = new WebSocket(`ws://127.0.0.1:${r.port}/rooms/${code}/ws`), got = [];
      ws.onmessage = e => got.push(JSON.parse(e.data));
      ws.onopen = () => { ws.send(JSON.stringify({ t: 'hello', id, name: id })); res({ ws, got }); };
      ws.onerror = rej;
    });
    const a = await open('alpha-123'), b = await open('bravo-123');
    const until = async f => { for (let i = 0; i < 100 && !f(); i++) await new Promise(x => setTimeout(x, 10)); assert.ok(f()); };
    await until(() => b.got.some(m => m.t === 'welcome'));
    a.ws.send(JSON.stringify({ t: 'to', to: '*', data: { hi: 1 } }));
    await until(() => b.got.some(m => m.t === 'msg' && m.data.hi === 1));
    const bad = new WebSocket(`ws://127.0.0.1:${r.port}/rooms/ZZZZZZ/ws`);
    await new Promise(res => { bad.onerror = res; bad.onclose = res; });
    a.ws.close(); b.ws.close();
  } finally { r.close(); }
});

// ---------- sync boxes (web 3.3) ----------
import { SyncCore, memoryBox, MAX_BLOB, PAGE_BYTES } from '../src/sync.js';
test('sync box: append-only log, paged reads, size limits', async () => {
  const box = new SyncCore(memoryBox());
  assert.equal((await box.append({ device: 'x', blob: 'AAAA' }))[0], 400, 'device id checked');
  assert.equal((await box.append({ device: 'phone-1234', blob: 'not base64!' }))[0], 400);
  assert.equal((await box.append({ device: 'phone-1234', blob: 'A'.repeat(MAX_BLOB + 1) }))[0], 413);
  const [st, r] = await box.append({ device: 'phone-1234', blob: 'AAAA' });
  assert.deepEqual([st, r.seq], [201, 1]);
  await box.append({ device: 'pc-123456', blob: 'BBBB' });
  let [, l] = await box.list(0);
  assert.deepEqual(l.entries.map(e => [e.seq, e.device, e.blob]), [[1, 'phone-1234', 'AAAA'], [2, 'pc-123456', 'BBBB']]);
  assert.equal(l.last, 2); assert.equal(l.more, false);
  [, l] = await box.list(1); assert.deepEqual(l.entries.map(e => e.seq), [2]);
  [, l] = await box.list(2); assert.deepEqual([l.entries.length, l.last], [0, 2]);
  for (let i = 0; i < 6; i++) await box.append({ device: 'pc-123456', blob: 'C'.repeat(900_000) });
  [, l] = await box.list(2);
  assert.ok(l.more && l.entries.length >= 1 && l.entries.reduce((a, e) => a + e.blob.length, 0) <= PAGE_BYTES, 'pages stay under the size limit');
});
test('local relay: sync box over HTTP', async () => {
  const r = await startRelay(0), base = `http://127.0.0.1:${r.port}`, id = 'ab'.repeat(16);
  try {
    assert.equal((await fetch(`${base}/sync/${id}`, { method: 'POST', body: JSON.stringify({ device: 'phone-1234', blob: 'QUJD' }) })).status, 201);
    const l = await (await fetch(`${base}/sync/${id}?after=0`)).json();
    assert.equal(l.entries[0].blob, 'QUJD');
    assert.equal((await fetch(`${base}/sync/nothex`)).status, 404);
  } finally { r.close(); }
});
