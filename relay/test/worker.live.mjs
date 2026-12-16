// Same conversation as the dev-server test, against `wrangler dev` (the real Worker + Durable Object in workerd).
// Run: npx wrangler dev --port 8799 & node test/worker.live.mjs http://127.0.0.1:8799
import WS from 'ws';
import assert from 'node:assert/strict';
const base = process.argv[2] ?? 'http://127.0.0.1:8799', origin = 'http://localhost:5000';
assert.equal((await fetch(`${base}/rooms`, { method: 'POST', headers: { Origin: 'https://evil.example' } })).status, 403, 'other sites refused');
const { code } = await (await fetch(`${base}/rooms`, { method: 'POST', headers: { Origin: origin } })).json();
assert.equal((await fetch(`${base}/rooms/${code}`, { headers: { Origin: origin } })).status, 200);
assert.equal((await fetch(`${base}/rooms/ZZZZZZ`, { headers: { Origin: origin } })).status, 404);
const open = id => new Promise((res, rej) => {
  const ws = new WS(base.replace('http', 'ws') + `/rooms/${code}/ws`, { headers: { Origin: origin } }), got = [];
  ws.on('message', d => got.push(JSON.parse(d.toString())));
  ws.on('open', () => { ws.send(JSON.stringify({ t: 'hello', id, name: id })); res({ ws, got }); });
  ws.on('error', rej);
});
const a = await open('alpha-123'), b = await open('bravo-123');
const until = async f => { for (let i = 0; i < 200 && !f(); i++) await new Promise(x => setTimeout(x, 10)); assert.ok(f()); };
await until(() => b.got.some(m => m.t === 'welcome' && m.host === 'alpha-123'));
a.ws.send(JSON.stringify({ t: 'to', to: '*', data: { big: 'x'.repeat(250_000) } }));
await until(() => b.got.some(m => m.t === 'msg' && m.data.big?.length === 250_000));
b.ws.close();
await until(() => a.got.some(m => m.t === 'members' && m.members.find(x => x.id === 'bravo-123')?.online === false));
a.ws.close();
// Sync box (web 3.3): append, read back, page past it.
const box = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
const post = blob => fetch(`${base}/sync/${box}`, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ device: 'live-test-1', blob }) });
assert.equal((await post('QUJD')).status, 201);
assert.equal((await post('REVG')).status, 201);
const l = await (await fetch(`${base}/sync/${box}?after=1`, { headers: { Origin: origin } })).json();
assert.deepEqual(l.entries.map(e => [e.seq, e.blob]), [[2, 'REVG']]);
assert.equal((await post('bad blob!')).status, 400);
console.log('worker live test: ok', code, 'sync box ok');
