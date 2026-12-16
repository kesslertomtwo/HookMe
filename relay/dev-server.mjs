// Local stand-in for the Cloudflare relay (same RoomCore, same routes), for development and the browser tests.
// Run: node relay/dev-server.mjs [port]   (needs `npm install` in relay/ for the ws package)
import http from 'node:http';
import { WebSocketServer } from 'ws';
import { RoomCore, newCode, validCode } from './src/room.js';
import { SyncCore, memoryBox, BOX_ID } from './src/sync.js';

export function startRelay(port = 8787) {
  const rooms = new Map(), boxes = new Map();
  const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,POST', 'Access-Control-Allow-Headers': 'content-type' };
  const send = (res, status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json', ...cors }); res.end(JSON.stringify(obj)); };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
    if (url.pathname === '/health') return send(res, 200, { ok: true, service: 'hookme-relay (dev)' });
    const sm = url.pathname.match(/^\/sync\/([0-9a-f]{32})$/);
    if (sm && BOX_ID.test(sm[1])) {
      if (!boxes.has(sm[1])) boxes.set(sm[1], new SyncCore(memoryBox()));
      const core = boxes.get(sm[1]);
      if (req.method === 'POST') { let t = ''; req.on('data', d => { t += d; }); req.on('end', async () => { let j = null; try { j = JSON.parse(t); } catch {} const [st, b] = await core.append(j); send(res, st, b); }); return; }
      core.list(url.searchParams.get('after')).then(([st, b]) => send(res, st, b)); return;
    }
    if (url.pathname === '/rooms' && req.method === 'POST') { let c; do c = newCode(); while (rooms.has(c)); rooms.set(c, new RoomCore()); return send(res, 201, { code: c }); }
    const m = url.pathname.match(/^\/rooms\/([A-Z0-9]{6})$/);
    if (m && rooms.has(m[1]) && !rooms.get(m[1]).closed) return send(res, 200, { exists: true, members: rooms.get(m[1]).view().length });
    send(res, 404, { exists: false });
  });
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1_000_000 });
  server.on('upgrade', (req, socket, head) => {
    const m = new URL(req.url, 'http://x').pathname.match(/^\/rooms\/([A-Z0-9]{6})\/ws$/);
    const room = m && validCode(m[1]) && rooms.get(m[1]);
    if (!room || room.closed) { socket.write('HTTP/1.1 404 Not Found\r\n\r\n'); return socket.destroy(); }
    wss.handleUpgrade(req, socket, head, ws => {
      ws.on('message', (d, binary) => { if (!room.receive(ws, binary ? '' : d.toString())) ws.close(4001, 'refused'); });
      ws.on('close', () => room.drop(ws));
    });
  });
  return new Promise(res => server.listen(port, '127.0.0.1', () => res({ server, rooms, boxes, port: server.address().port, close: () => { wss.close(); server.close(); } })));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const r = await startRelay(+(process.argv[2] ?? 8787));
  console.log(`HookMe relay (dev) on http://127.0.0.1:${r.port}`);
}
