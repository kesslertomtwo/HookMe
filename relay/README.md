# HookMe relay

Live at **https://hookme-relay.kessler-tom-two.workers.dev** (deployed 2026-12-15; `/health` answers `{ ok: true }`).

Cloudflare Worker + Durable Object that lets 2–5 phones converge on music from anywhere. It only passes messages;
the host's phone runs the algorithm. Protocol: top of `src/room.js`.

- `src/room.js`: the room logic (plain JS, tested in node).
- `src/sync.js`: sync boxes (web 3.3): an append-only log of encrypted change batches per person; `SyncBox` Durable Object in worker.js.
- `src/worker.js`: Worker routes + the `Room` Durable Object (2 h expiry by alarm, storage wiped).
- `dev-server.mjs`: the same rooms on a local node server (`npm install && npm run dev`), used by tests.
- Tests: `npm test` (logic + local server). Against the real Worker in workerd:
  `npx wrangler dev --port 8799` then `node test/worker.live.mjs http://127.0.0.1:8799` (passed 2026-12-15).
- Deploy: `.github/workflows/relay.yml` on every push to `relay/**` once the repo has the secrets
  `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`; without them it runs the tests and skips the deploy.
  Free plan: SQLite-backed Durable Objects (`new_sqlite_classes` in wrangler.toml).
- Only `https://kesslertomtwo.github.io` (and localhost) may connect (`ALLOWED_ORIGINS`).
