# HookMe

Judge short music samples on gut instinct; get a playlist that fits your mood.

**Open it:** https://kesslertomtwo.github.io/HookMe/ (phone or PC). Everything runs in the browser; votes, history and the clip cache stay on the device (IndexedDB).
**Try it offline:** https://kesslertomtwo.github.io/HookMe/?demo uses a built-in demo catalog of generated tones, with its own separate storage.
**Phone check:** https://kesslertomtwo.github.io/HookMe/probe/

| Path | What |
|---|---|
| `index.html`, `app/` | UI (from the lab's wwwroot; `api()` calls go to the in-page engine) |
| `engine/` | Browser port of the C# server: catalog (Deezer JSONP, Apple RSS/iTunes), store (IndexedDB), taste GP + acquisition, preference model, discovery, prefetch, playlist, sessions, `api.js` routes |
| `sw.js` | Generated offline cache (`node tools/build-sw.mjs` after changing shipped files) |
| `tests/` | `node --test tests/engine.test.mjs tests/port.test.mjs` (golden vectors from C# + behaviour tests); `node --test tests/sw.test.mjs`; `python3 tests/ui/smoke_web.py` (headless phone-sized run on `?demo`), `offline.py`, `update.py`, `first_sample.py` |
| `lab/` | C# reference app, simulator and diagnostics report. See `lab/README.md` |

Plan and status: `PLAN.md`, `LEDGER.md`.
