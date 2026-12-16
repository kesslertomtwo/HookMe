# HookMe web app plan (decided 2026-12-15)

**Decision:** HookMe moves into the browser as one web app at https://kesslertomtwo.github.io/HookMe/ (phone and PC).
The C# code in `lab/` stays as the **lab**: simulator, tuning, diagnostics report, and the reference implementation that the browser port is checked against (golden vectors). It gets no new user features.
A small **relay server** (Cloudflare Worker + Durable Object) lets 2–5 people converge from anywhere.

## Architecture
```
/                 web app (GitHub Pages, static, installable)
  app/            UI (from lab/src/HookMe/wwwroot, api() calls routed to the local engine)
  engine/         browser port of the server: catalog, discovery, taste GP, acquisition, playlist, diagnostics
  store           IndexedDB: profiles, votes/models, tracks, clip cache, runs, logs
/relay            Cloudflare Worker + Durable Object "Room" (WebSocket); deployed by GitHub Actions
/lab              C# reference + simulator (dotnet run --project lab/tests/HookMe.Tests -- --sim 16 | --diag zip)
/probe            phone capability check
```
**Phone check (passed on Android):**
- Deezer API through JSONP only; Deezer and Apple previews fetch and decode (sound analysis works).
- Apple RSS charts and iTunes search by direct fetch.
- IndexedDB about 10 GB.

**Group convergence (2–5 people):**
- The **host's phone runs the algorithm**; the relay only passes messages.
- On join, each member sends their taste data (recent observations with fingerprints, about 100–300 KB) and the host builds one taste model per person.
- The host picks samples for the group and broadcasts *which sample and where in it*. Each phone fetches and plays the preview itself, votes, and the votes go back through the relay.
- Each member's phone updates its own taste model with its own votes, so groups also teach everyone's solo model.
- Rooms: 6-character code, max 5 members, expire 2 h after last activity, no accounts, nothing stored after expiry.
- The relay sees song keys, votes and display names, never audio or sign-ins.

**Group algorithm (lab first, then port):**
- Soft-min of everyone's predicted enjoyment ("nobody hates it") is right for 2 people. With 5 it drifts toward bland middle-of-the-road picks.
- To test in the simulator with N = 3–5:
  - **Consensus:** soft-min (current).
  - **Veto + champions:** each pick must clear everyone's "won't hate it" bar, and the slot rotates to the person whose taste the playlist has served least. Playlist built the same way.
  - Mix of the two by a "Crowd-pleaser ↔ Everyone gets their song" slider.
- Metric: joint banger rate plus the *worst-served member's* banger rate (fairness).

## Stages
1. **Engine + solo on phone.**
   - Port the catalog (Deezer JSONP, Apple RSS/search), discovery, clip fetching (previews cached in IndexedDB), taste GP, acquisition (with the v0.8 variety rules), playlist ranker, and preference model.
   - Route the existing UI's `api()` to the engine.
   - Golden-vector tests: C# writes fixtures, and the JS must match.
   - Done when a full solo run works on the phone from the Pages URL.
2. **Exports + diagnostics + import.**
   - Amazon CSV (download).
   - YouTube through Google Identity Services: the user creates a *Web application* OAuth client, origin `https://kesslertomtwo.github.io`, no secret.
   - Diagnostics zip in the browser (same format, so `lab --diag` reads it). *(Web 3.0: in-app summary + raw .jsonl export; the lab reads the .jsonl.)*
   - Import votes/history from the PC app (export file).
3. **Relay + groups.** Worker + Durable Object, GitHub Action deploy, room UI (create, join by code or link, member list, live votes, results for all). Group algorithm chosen in the lab simulator first.
4. **Polish.** ~~Installable app (manifest + service worker), offline shell~~ (done, web 1.6), ~~fingerprint check in the browser, lock-screen controls~~ (web 3.0), cache limits, Last.fm (optional key in settings).
   Relay also unlocks menu item 14: auto-sync between devices (backup format over the relay, or a small KV store).

## What the user needs to do
- Stage 2: Google Cloud → OAuth client of type *Web application*, authorized JavaScript origin `https://kesslertomtwo.github.io` (Claude walks through it).
- Stage 3, can be done any time before:
  1. Create a free Cloudflare account.
  2. Create an API token from the **Edit Cloudflare Workers** template.
  3. Copy the **Account ID** from the Workers dashboard.
  4. In GitHub → hookme → Settings → Secrets and variables → Actions, add `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`.

  The Action then deploys the relay on every push. Claude cannot create accounts or reach Cloudflare from its workspace.

## Risks
- Deezer JSONP is an old, undocumented-in-practice path. If it disappears, Deezer data needs a proxy. The relay Worker can serve as that proxy, within the free tier: 100k requests/day.
- Free-tier Worker CPU is 10 ms per request. The relay only forwards messages, so this is fine; never run the algorithm on the server.
- Group runs depend on every phone loading the same preview. A member whose clip fails is counted as "skip" for that sample.
