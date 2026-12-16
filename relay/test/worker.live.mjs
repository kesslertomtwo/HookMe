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
console.log('worker live test: ok', code);
