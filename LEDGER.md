# HookMe ledger

Running record of decisions, facts and lessons, so a new conversation can pick this up without losing anything. Newest entries go at the top of each section.

## Current direction (2026-12-15)
**Read PLAN.md first.** The user approved the following:
- The browser app becomes the main app (phone + PC), at https://kesslertomtwo.github.io/HookMe/.
- The C# code moves to `lab/` as simulator/reference; no new user features there.
- A Cloudflare relay for remote converge with **2–5 people**.

Repo: github.com/kesslertomtwo/hookme (Claude pushes via the GitHub app; Pages settings are the user's).
**App URL: https://kesslertomtwo.github.io/HookMe/ (capital H and M; Pages paths are case-sensitive and the repo is named HookMe. /hookme/ gives a 404).**
Paths in older sections below (src/, tests/, wwwroot/) are now under `lab/`.

## Status (2026-12-16, web 3.3: sync between your devices (menu item 14); the 20-item menu is done)
- Setup → **Your data** → **Sync your devices** → Turn on sync → share/copy the link (`…/HookMe/#sync=<key>`); open it on the other device → **Turn on sync**. After that it runs by itself: at start, ~3 s after every run (solo, duo, room host and member), when the page comes back to the front, and every 2 min on the setup screen. "Sync now", "Add another device", "Turn off on this device".
- `engine/sync.js` `SyncService`: pull (decrypt, `applyBatch`), then push the finished runs whose hash changed (`store.sync.sent`), in batches ≤ 1.2 MB raw (split again if the sealed blob > 950 KB). A batch = people (id, name, settings for new ones), runs, the songs they mention (with fingerprints), hook marks, duo history, YouTube matches, hook tuning. Merge: new runs added; existing runs gain missing votes, a longer playlist, feedback/YouTube; taste models rebuilt from all votes for the people touched; fingerprint stats recomputed when runs arrive. **Settings stay per device.** Received runs are marked sent, so nothing echoes.
- People: the first profile is `me` on every device, so "Me" matches by id. On joining, a profile with the same name (case and spaces ignored) adopts the other device's id (`rekeyProfile`: runs, votes, models, hook marks, duo keys).
- Crypto: 32-byte key in the link (base64url, 43 chars); box id = first 32 hex of SHA-256("hookme-sync|" + key); batches gzip (CompressionStream) then AES-GCM (12-byte IV), base64. The link is removed from the address bar as soon as it's read. Anyone with the link can read and add to your history: say "keep it private" (the share text does).
- Relay: `relay/src/sync.js` `SyncCore` (append-only, 1 MB per batch, 50 MB per box, 4 MB pages, 180-day expiry after the last write) + `SyncBox` SQLite Durable Object (`SYNCS` binding, migration v2) + dev server routes. Checked in workerd (`wrangler dev`) and in the live test after deploy.
- Tests: port "sync: …" (two engines + in-memory box: same-name merge, settings per device, same taste on both, no echo, an edited run carries over, ciphertext only, wrong key fails); relay 6/6; `tests/ui/sync.py` (two browsers + dev relay). 69/69 node; 16 UI tests clean.
- Not handled (by design for v1): deleting a run or a person doesn't sync; two devices renaming the same person keep their own names; a profile with the same name but a *different* person on the other device gets merged (ask the user if this ever matters).

## Status (2026-12-16, web 3.2: rooms, "Friends anywhere" (menu item 11))
- Setup → **Friends anywhere** → Start a room (6-character code, **Invite friends** = share sheet / copy link `…/HookMe/#room=CODE`) or join by code or link. Up to 5 people, each on their own phone, anywhere. Kid profiles can't join rooms (v1).
- **Host** (`engine/group.js` `GroupService.addGuest`): each member's taste arrives (`GET /api/group/taste/{profile}` on their phone: newest 300 votes with tracks + fingerprints, ~1 KB per vote) and becomes a guest: profile `guest:<member id>` with `guest: true`, a PreferenceModel rebuilt from those votes, and `store.guestRuns` for the taste GP. Guests are never saved (`saveAll`/`saveProfilesNow` filter them), not listed in `/api/state`, and removed when the session finishes (`sessions.onGroupEnd`). Session: `POST /api/session { group: true, clean }` allows up to 5 listeners; clean lyrics if anyone asks for it; `next()` items carry `track` (wire form). The group rule (mix 0.5) picks; the A/B playoff is skipped in rooms.
- **Messages** (inside relay `{t:'to'}`): taste → host; host → all: `start`, `preload {track, offset}` (as soon as the host has decoded a sample, so friends' phones fetch it ahead), `play {key, i, offset}`, `tally {key, votes}`, `done {playlist (wire), match, names}`, `resend` (members send their updated taste for the next round). Members → host: `vote {key, vote, rt}` (a clip that failed to load = Skip). Members only obey the host.
- **Members** (`/api/group/local/start|vote|finish`, `/api/group/clip`): play from their own cache (`cache.ensure`), apply their own votes to their own model, keep the run (`run.room = { code, names, match }`), so rooms teach solo taste too. Results screen on every phone; **Back to the room** for another round.
- Relay URL: `app/room.js` `RELAY` (live Worker), `?relay=http://127.0.0.1:PORT` for tests. Member id: `localStorage hookme.member`.
- Tests: port "room: …" (host + 2 member engines, direct messages: nobody hears what they already judged, clean for all, guests vanish and aren't saved, members' models learn, duo-room match history); `tests/ui/room.py` (3 browsers + `relay/dev-server.mjs`: lobby ready states, live tally "2 of 3 liked it", same 30-song playlist on all three, each member's history has the run, round 2 ready). 68/68 node, 14 UI tests clean.
- **Not yet tried on real phones over the live relay.** First real room is the integration test: watch for the preview fetch time on members' phones (they start downloading when the host decodes a sample, ~1–4 samples ahead).

## Status (2026-12-15, web 3.1: relay server built; group rule chosen)
- **Relay** (`relay/`): `RoomCore` (protocol, 5 members, 600 KB frames, rate limit 30/s burst 60, host = first in, reconnect keeps place and role, 2 h expiry) + Worker/Durable Object (`POST /rooms`, `GET /rooms/{code}`, `/rooms/{code}/ws`, origin allow-list) + `dev-server.mjs` (same logic on node + ws). Tests: `cd relay && npm test` (4) and `test/worker.live.mjs` against `wrangler dev` (real workerd; passed). Deploy: `.github/workflows/relay.yml` (tests, then wrangler-action if the two Cloudflare secrets exist; otherwise a notice and no deploy). **Deployed 2026-12-15: https://hookme-relay.kessler-tom-two.workers.dev** (workflow runs `test/worker.live.mjs` against it after each deploy). Setup lessons: the repo uses SHA-256 object IDs, so `actions/checkout` fails ("couldn't find remote ref"); the workflow clones by branch. The first token lacked Workers Scripts edit ("No access to the specified resource"); the workflow's check step prints token status, visible accounts and the workers.dev subdomain without printing secrets. Claude's sandbox can't reach workers.dev: verify through the Action.
- **Group rule**: `groupJoint` / `championOf` in taste.js, `rank(..., group)` in playlist.js, `settings.groupMix` (default 0.5). Numbers and decision in PLAN.md. Applies to same-device duos now too (sim: duo worst-served member 65 → 72 %, playlist bangers 55 → 60 %). Golden vectors unchanged (λ = 0 path is the old code).
- `tests/sim_group.mjs [groups] [sessions] [sizes] [lambdas]`: slow for 5 people (GP refits): 8 groups × 3 sessions × 3 rules ≈ 4 min per size; run sizes in parallel. The 16-group, 4-size sweep didn't finish in 25 min.
- **Next: the room in the app** (PLAN.md "Room in the app: spec").
- Tests 67/67 node, relay 4/4, smoke + match_card UI clean.

## Status (2026-12-15, web 3.0: the rest of the 20-item menu that needs no server)
Done in one batch: 9, 13, 15, 16, 18, 19, 20. Left: 11 and 14 (both need the Cloudflare relay; user action in PLAN.md).
- **9 More like this** (play screen button, key M; solo only, not kid runs): counts as Love, then `POST /api/session/{id}/like { key, requeue }` → `SessionService.moreLike`. The page hands back the samples it had chosen but not played (`requeue`), so the change is heard from the very next sample. `s.anchor = { key, left: LikeSpan = 6 }`: in `#choose`, up to half of each batch is replaced by the ready songs closest to the anchor (GP kernel normalised by selfVar), one song per artist over the whole lean (first try gave the same artist 2.4 of 6 samples). Trace mode `Like`. In the background `Prefetcher.stockLike` → `Discovery.like` (artist top 4 + 4 related × 2, interleaved) stocks up to `LikeStock` = 8 clips outside the genre quota; they're protected for the session (`s.likeKeys`). Undo of the vote clears the anchor. Measured (demo, 10 runs): same-genre samples in the next 6: 0.0 → 3.0; same artist 1.0. Touch: hold on the circle was already "replay", so it's a button, not a long-press.
- **20 Diagnostics summary**: `engine/diagnostics.js` (`summarize`, `summaryText`, `auc`, `modelVerdict`), `GET /api/diagnostics/summary`. History screen → "How it's going": like rate (last 8 runs vs earlier), model AUC with a plain verdict, time to first sample, like rate by how the sample was chosen, top problems, **Copy this summary** (text for pasting into a chat). An undone vote counts by its last word.
- **15 Auto-export to YouTube**: device setting `store.youtube.auto` (`PUT /api/youtube/auto`; YouTube fold checkbox). After a run, if the page holds a Google token (< 1 h old) it exports at once with the default name; otherwise it says one tap signs in. With auto on, the YouTube button skips the name form. Pop-ups need a tap, so the first export after each hour still needs one.
- **16 Play on YouTube without saving**: `YouTubeExporter.queue(run)` → `https://www.youtube.com/watch_videos?video_ids=…` (≤ 50, playlist order) from known matches: no quota, no sign-in. `POST /api/runs/{id}/youtube/match` looks up unmatched songs (searches only, nothing inserted). Results: **Play on YouTube (N)** link + **Find M more on YouTube**. watch_videos is undocumented (confirmed working in a Dec 2026 write-up); if YouTube drops it the link 404s and nothing else breaks.
- **13 Match card**: `app/card.js` draws 1080×1350 PNG on a canvas (riso look; disc overlap grows with the match; names in each crescent, shrunk to fit, or above the discs when the match is very high). Results → **Match card** (duo runs): shows the picture + "Save the picture"; on a phone with file sharing it opens the share sheet. Songs listed = "You both…"/"It hooked both…" first.
- **18 Lock screen / headset controls**: a looping ±1-LSB WAV `<audio>` makes the page a media session during solo runs (started inside the Start tap). ⏭ = Love, ⏮ = Not this one, ⏯ = Keep (kid runs: ⏭ Yes, ⏮ No). Now-playing shows the song (or "Sample n of N" in blind mode) and the key legend. Off at finish. **Needs a real-phone check**: does Android show the controls, and does Web Audio keep playing with the screen locked (Firefox and Chrome)?
- **19 Fingerprint check in the browser**: `engine/calibration.js` ports Calibration.cs (Fisher weights, held-out AUC, trust .1–.8, seeded RNG). Setup → **Fingerprint check** fold. ~24 Deezer playlist searches × 15 different-artist songs; downloads 12 at a time; the page's analysis loop fingerprints them first (`prefetcher.analysisFirst`); each clip deleted once done (clips cached before are kept). Refused on mobile data (~150 MB). Result stored as `store.calibration`, applied at every start (`store.audioWeights`, `DefaultParams.audioVar`). **Not yet run on real music**: the numbers are the open question from v0.7.
- Tests 66/66 node (4 new); UI: more_like.py, match_card.py, media_session.py added, youtube_flow.py extended (find + auto). All 13 UI tests and first_sample (24–52 ms) pass. Variety sim unchanged (s3 13 % / 65 %).

## Status (2026-12-15, web 2.9: decades, presets, Wi-Fi only)
- **Decades**: Steer it → "More from these decades" chips (60s–2020s) → `settings.decades`. Prior +0.2 for songs in a picked decade; `Discovery.seed` also fetches "<decade> hits" playlists (2 per decade, 50 songs; a song with no year takes the decade's first year). Stocking treats them as steering songs (same `SeedMin` = 12 as named artists).
- **Steering is capped** (`steerOf`, `SteerShare` = 0.5 in model.js): named-artist and decade songs are at most about half the samples (re-picked from the rest when over). Measured: 1980s share of the first 12 samples 0.27 → 1.00 before the cap (any lift wins when there are no votes, and the whole decade playlist was stocked first), 0.50 after. Stocking now gives steering songs a head start only up to `2 × seedNeed`. Named artists: 3.75 of 12 (avg of 12 runs) vs 0.6 without.
- **Presets**: chips under the moods; "Save these settings as a preset" (name, ≤ 8) stores mood + `PRESET_KEYS` (time, sample length, playlist length, sliders, decades, loved/hated genres, clean, languages); not the listener, region, named artists or kid mode. Tap = apply; × = delete; the chip lights when the current settings match. `cleanSettings` validates them (kid rules never leak into a preset).
- **Wi-Fi only** (Your data): background stocking stops on mobile data (`Prefetcher.onMobileData`: `connection.type === 'cellular'`, or Data Saver with an unknown type). A session that runs dry still downloads just enough to play. Only Chrome on Android reports the connection type; elsewhere it downloads as usual (the checkbox says so).
- Not done from this batch: 18 lock-screen/earbud controls. Media Session needs a playing `<audio>` element (samples play through Web Audio), so it needs a silent-audio trick that can only be judged on a real phone.
- Tests 62/62 node (5 clean runs in a row); UI: presets.py added. Variety sim (2 liked) s3: 13 % rejected-genre share, 65 % likes (unchanged).

## Status (2026-12-15, web 2.8: hear playlist songs; 10 more songs)
- Results: each song has a **Play** pill (`POST /api/preview/{key}` → `cache.ensure` downloads the preview if it isn't cached → `clip:` URL + hook offset). Starts 2 s before the hook; a second tap stops; tapping another song switches; leaving the screen stops. No preview → the pill says so and disables.
- Results: **10 more songs** (`POST /api/runs/{id}/more { count }` → `SessionService.more`): ranks again with the current votes, from songs already in the store (no network: an empty `gathering` is passed), appends the best 10 not already on the list (songId dedupe). The first songs stay in place. If the run is on YouTube, `youTubeLeft` grows and **Finish YouTube playlist** adds them to the same playlist.
- Bug caught by the UI test: `build()`'s `names` argument is the *genre-name Map* (for "why" lines), not listener names. The engine test now asserts every new song has a why line.
- Tests 60/60 node; share.py covers preview + 10 more.

## Status (2026-12-15, web 2.7: share a playlist as a link)
- Results → **Share link**: `engine/share.js` packs `{ v:1, t, b, m, at, s:[[artist, title, artistId]] }` as deflate-raw + base64url in `#p=z…` (fallback `#p=j…` without CompressionStream). The list lives in the fragment, so nothing is uploaded and no server is needed. 30 demo songs → 567-character URL. On a phone it opens the share sheet (`navigator.share`); elsewhere it copies the link (or shows it in a box to copy).
- Opening a link → **shared** screen: who/title/date, songs with YouTube/Amazon search links, Copy as text, and **Find my own version**: sets the listener's seed artists (`shareSeeds`: up to 5 most-heard artists; Apple `am:` ids resolve by name) and goes to setup with a note. This is the invite loop from the 250K discussion: every shared list is a door to the app.
- The default profile name "Me" is never put in a link ("A HookMe mix"); the date is the local day (UTC showed tomorrow in the evening).
- Leaving the shared screen clears the fragment; a damaged link opens setup with "That shared link is damaged or incomplete".
- Tests: port "share link…" (round trip incl. unicode, < 1,500 chars for 30 songs, garbage rejected, seeds valid); `tests/ui/share.py` (make → share → fresh browser opens → Find my own version → 5 seed chips; bad link message).

## Status (2026-12-15, web 2.6: undo)
- Play screen: **Undo last vote** (link, shown after the first judged sample; one listener on the device, kid runs included) and **Z / Backspace**. Up to 5 samples back.
- Undo while the next sample plays: that sample goes back in the queue, the previous one plays again and is judged again (count and progress step back).
- Engine `POST /api/session/{id}/undo { key }` → `SessionService.undo`: only the most recent sample (409 otherwise). Each vote pushes a *local* snapshot (the track's belief entries per mood context, genre kills for its genres, set memberships, artist name/id, hook tuning, avgDecisionMs, hook marks, votes length), so undo is exact without cloning the whole model. Stack `UndoDepth` = 5 per session. Logged as `undo`.
- Test: 5 different votes then 5 undos → model JSON, timing and hook marks byte-identical to before; a 6th is refused; re-vote + finish counts only the kept votes. `tests/ui/undo.py` (button mid-sample, Z between samples).

## Status (2026-12-15, web 2.5: quick start from artists you like; settings saved at once)
- Setup → **Artists you like** fold (and a "New here? Name a few artists you like" nudge for a listener with no runs and no artists). Search box → `GET /api/artists?q=` (≥ 2 chars) → `catalog.searchArtists` (Deezer `/search/artist`, picture + fans; demo: name match). Up to 5, stored as `settings.seedArtists = [{ id, name }]` (validated, deduped in `cleanSettings`). Chips remove with one tap.
- `Discovery.seed(s, models)`: per artist, genres from their top song's album (`artistGenres`: Deezer keeps genres on albums), their top 6 + top 3 of 5 related artists (popularity fit). Tagged `source = "seed:<artist id>"` (an existing copy of the song takes the tag too).
- Prior: `priorFor` lifts seed-tagged songs of a current seed artist by +0.3 (same as a loved genre); `itemOf` carries `seed`.
- Stock: `Prefetcher.SeedMin` = 12 seed clips kept ready, stocked first. Fetched once per set of names per page load (`_seeded`); if those songs run out (e.g. explicit), the stock stops asking.
- Measured (demo, 5 runs): songs from the named artist + neighbours in the first 12 samples 0.6 → 3.4. The genre cap keeps the rest varied (deliberate: seeds start the run, votes take over).
- **Bug found by the UI test:** a setting changed while a big save was running (just after new songs were stocked) was lost on reload: the settings save sat in the queue behind the slow one. `store.saveProfilesNow()` writes profiles at once on every settings PUT and new profile (queued full saves hold live objects, so they can't write older settings back). Adding a person no longer waits on a full save.
- Tests: port "quick start…"; `tests/ui/seeds.py` (nudge, search, Enter picks, survives reload, remove survives reload). first_sample.py takes the repo root as its argument (`python3 tests/ui/first_sample.py .`): 65/11/11 ms.

## Status (2026-12-15, web 2.4: kid mode; YouTube quota follows Google's June 2026 rules)
**Kid mode** (profile setting `kid`; ★ on the chip; "Kid" checkbox when adding a person, or Who's listening → Kid mode):
- `cleanSettings` forces it: clean only, blind off, Kids (`KIDS_GENRE` = 95) loved and never hated, budget ≤ 3 min, playlist ≤ 20. Turning kid mode off leaves those values for the grown-up to change. Clean/blind checkboxes are disabled while on; the sliders cap at 3 min / 20 songs.
- Stock keeps `Prefetcher.KidsMin` = 24 Kids clips (other loved genres keep 6), so kids' songs fill a good share of a run (genre cap still mixes in other clean music).
- Play screen (solo, same device only): two huge buttons, 👍 Yes! = Love, 👎 No = NotThis. No Hooked, no Keep, no genre veto. Swipes and circle taps are ignored; arrow keys map to Love/NotThis. Samples wait 8 s past the clip (not 3) before counting as skip.
- No playoff (engine returns no pairs); the playlist extras are still gathered.
- Tests: port "kid mode…" (settings rules, API clamps, no playoff, ≤ 20 songs); `tests/ui/kid_mode.py` (add kid → two buttons → ArrowDown counts as No → no playoff → playlist ≤ 20).

**YouTube quota** (checked against Google's docs 2026-12-15): since 1 June 2026 `search.list` has its own bucket of **100 calls/day** (1 each); other calls draw on 10,000 units (playlist/playlistItem insert = 50). The old code charged 100 units per search against 10,000, so it neither showed nor enforced the real limit (30 searches per fresh 30-song playlist → ~3 fresh playlists/day, not 2).
- `quotaLeft()` → `{ units, searches }`; ledger `store.youtube.quota = { day, used, searches }`.
- `estimate(run, fresh)` → `{ songs, units, searches, continuing, left }`.
- Export adds songs in playlist order and stops at the first song it can't look up (searches gone, or Google answers quotaExceeded: then our count is set to 0 left). Progress is in `run.youTube = { playlistId, added: [keys] }` (also in backups); `runView.youTubeLeft`. The results button becomes **Finish YouTube playlist (N to go)** and continues the same playlist; refused the same day with the local reset time ("after 2:00 AM"). A deleted playlist (404 on insert) clears the progress and says so.
- YOUTUBE_SETUP.md quota section rewritten.
- Still not verified against real Google (user hasn't set up the client ID yet).
- Tests 56/56 node + smoke, offline, youtube_flow, kid_mode, profiles.

## Status (2026-12-15, web 2.3: profiles on the setup screen)
User: "there doesn't appear to be any profile support (the only option is 'Me')". Profiles existed (per-person settings, taste model, history), but adding one was hidden in the closed "Who's listening" fold.
- Setup now opens with a row of name chips: tap to switch, "+ Add" for an inline name field. The chosen listener is remembered per device (localStorage `hookme.listener`), and the Taste screen follows it.
- Bug found by the new UI test: a new profile was saved ~100 ms later, so an immediate reload lost it. Now `POST /api/profiles` awaits `saveAll()`, and the page flushes pending saves on `visibilitychange` (hidden) and `pagehide`.
- `tests/ui/profiles.py`: add Maya → reload keeps Maya selected → a run trains Maya only ("Me" still empty).

### The 20-item enhancement menu (offered 2026-12-15 ~20:07; recorded here 21:55 because it was missing)
Done: 1 kid profile (2.3 chips + 2.4), 2 kids mode (2.4), 3 undo (2.6), 5 quick-start seeds (2.5), 6 decades (2.9), 7 ten more (2.8), 8 presets (2.9), 17 Wi-Fi only (2.9), 10 preview on results (2.8), 12 share link (2.7), 9 more like this, 13 match card, 15 auto-export, 16 play on YouTube without saving, 18 lock-screen/headset controls, 19 fingerprint check, 20 diagnostics summary (all 3.0). 4 haptics already existed (`buzz`).
11 two phones anywhere: done (relay 3.1, rooms 3.2).
14 auto-sync between devices: done (3.3). **The 20-item menu is complete.**

### User's order (2026-12-15 20:28), in this sequence
**21:29 decision: no Spotify (user has no Premium, which dev mode requires) and no Apple MusicKit (won't pay $99/yr). Exports = YouTube + Amazon CSV + "other stuff".** Spotify notes below are kept for reference only.
1. ~~Profiles~~ (done, 2.3).
2. ~~Spotify export~~ (dropped).
   - Plan: Authorization Code + PKCE in the page (no secret), redirect URI `https://kesslertomtwo.github.io/HookMe/`, scope `playlist-modify-private`.
   - Match by `isrc:` search first (exact), then artist + track.
   - Create a private playlist, add 100 URIs per call.
   - User creates a Spotify developer app and adds himself (and family) under User Management, since dev-mode apps are allowlist-only.
   - **Check Spotify's current developer-mode rules with a web search first** (they tightened in 2025).
   - Write a SPOTIFY_SETUP.md like YOUTUBE_SETUP.md; test with a fake Spotify at the network level, like youtube_flow.py.
3. ~~Kids mode~~ (done, 2.4).
4. ~~Quick-start seeds~~ (done, 2.5).
5. ~~Undo last vote~~ (done, 2.6).
6. ~~Share a playlist as a link~~ (done, 2.7).
7. Two phones anywhere (relay; needs the user's Cloudflare account).

## Status (2026-12-15, web 2.2: "Clean lyrics only", on by default; blind off by default)
The user's 4-year-old daughter made the calls in a run and enjoyed it. A playlist had earlier included "Smack My Bitch Up" via "More from The Prodigy".
- Tracks carry `explicit` (true/false/null) + `explicitChecked`. Deezer: `explicit_lyrics` from every listing and /track. Apple's legacy RSS has no flag, so `RegionalCatalog.explicitOf` looks the song up on Deezer search, then iTunes Search (`trackExplicitness`).
- `cleanOnly` (default **true**; old profiles get it on via cleanSettings) → `cleanOk(t, s)`: only songs *known* clean. Unknown counts as not clean, because a child may be choosing.
- Enforced in `wanted` (samples, stock, warm-up), stocking (each unrated pick is rated before download; explicit/unknown skipped) and the playlist pool.
- Clips cached before 2.2 aren't thrown away: each pass rates up to 60 unrated cached clips (3 at a time), keeps the clean ones and drops the rest. Until rated they aren't played.
- `blind` default is now **false** (new profiles; existing ones keep their choice).
- UI: "Who's listening" → "Clean lyrics only…" checkbox. The demo catalog marks about 1 song in 7 explicit.
- Sim (2 liked genres, demo): s3 13 % rejected-genre share / 65 % likes with clean on vs 3 % / 67 % with it off. The demo catalog is small and the filter removes a seventh of it, so liked genres run dry sooner; not a regression (same numbers as 1.3 with it off).
- Tests 55/55 (fixtures now say `explicit: false` explicitly).

## Status (2026-12-15, web 2.1: loving a genre stocks it)
User: "set it to Kids and it didn't give me any kids songs". Trace (run 2ap1xvj607an, 01:26Z, app 1.5): loved [95], 115 clips ready, 27 samples, 0 Kids. Loved genres only steered *discovery draws* and the prior, and discovery never runs while the stock is full.
- `Prefetcher.lovedShort(s)`: loved, non-hated genres with fewer than `LovedMin` = 6 ready clips. The pass now runs even with a full stock when one is short, fetches exactly those genres' charts (`expand({ only, chartsOnly })`), and stocks their songs first. `widenIfNarrow()` also fires mid-session for a short loved genre.
- Test: stock full of 8 genres, then love Kids → 1 chart fetched (exactly 95), ≥ 6 Kids clips, ≥ 2 Kids samples in the next session's first 12. Fails on the old code; setup is deterministic (clips stocked directly).
- Same trace: preloaded picks show as `Probe*`; first sample 91 ms (was 8–10 s on 1.0).

## Status (2026-12-15, web 2.0: "Taste" screen)
- Nav → **Taste** (`GET /api/taste/{profile}`):
  - "Landing with you": genre belief bars.
  - "Artists you love": `topArtists`.
  - "Not for you right now": disliked or explicitly killed genres, each with **Give it another chance** (`POST /api/taste/{profile}/forgive` → `PreferenceModel.forgiveGenre`: clears that genre's beliefs in all moods and its kill weight; the background restock picks it up again).
  - "Your runs": likes / votes per run (skips excluded), last 20.
- Fits the user's stance (people are loath to reject whole genres): the soft "turned down" state is now visible and reversible in one tap.
- Tests 51/51 node; screenshots checked.

## Status (2026-12-15, web 1.9: YouTube playlists from the web app)
- `engine/youtube.js` ports YouTube.cs: `scoreOfficial` / `pickOfficial` (Topic > VEVO > artist channel; covers/karaoke/live/... penalised; HTML entities decoded), quota ledger by Pacific day in `store.youtube.quota`, matches cached in `store.ytMatches`, private playlist, songs with no official upload listed and skipped.
- Sign-in: Google Identity Services token flow in the page (`initTokenClient`, scope youtube). A 1-hour access token lives in memory only: no client secret, no refresh token, so no 7-day expiry problem. The GIS script loads only on the results screen when a client ID is set, so the pop-up opens straight from the tap.
- Setup → **YouTube**: paste the client ID (validated: ends in .apps.googleusercontent.com). It travels with backups (with ytMatches).
- **User action needed:** create a *Web application* OAuth client, origin `https://kesslertomtwo.github.io`, YouTube Data API v3 enabled, self as test user. Guide: `YOUTUBE_SETUP.md` (repo root; the lab's Desktop-client guide stays in lab/).
- Tests:
  - node: C# scoring cases, export sequence against a fake API (private, karaoke-only skipped, quota counted, cached matches make a re-export search-free, a 401 reports "sign-in expired" and costs nothing, quota refusal), client ID in backup.
  - `tests/ui/youtube_flow.py`: real UI with GIS and googleapis faked at the network level; 30 songs added, every call carries the token, no page errors.
- **Not yet verified against real Google** (sandbox has no network to it). First real export is the integration test; watch for origin_mismatch and the pop-up on Android Firefox.
- New guard: `tests/sw.test.mjs` parses every shipped script as an ES module. It caught a stray apostrophe and a leftover line from an edit in this change.

## Status (2026-12-15, web 1.8: move your data between devices; import the PC app's history)
Each browser keeps its own IndexedDB, so the phone, the PC's Firefox and the PC app were three separate histories.
- Setup → "Your data": **Save a backup** (`GET /api/backup`: profiles, runs, tracks incl. fingerprints, hook marks, pairs, artist context, hook tuning; no clips, no event log) and **Load a backup** (`POST /api/import`, multiple files).
- Import also reads the PC app's own files from `%LOCALAPPDATA%\HookMe` (profiles.json, runs.json, tracks.json, model-*.json, hook-marks.json, pairs.json, artist-context.json). Others are skipped and named in the message (e.g. lan-key.txt).
- Merge rules: runs are deduped by id; tracks merge (genres, ISRC, year, fingerprint); this device keeps its own profile settings; the hook tuning with more samples wins; artist context keeps the newer copy.
- Preference beliefs are **rebuilt from all votes with the current rules** (`PreferenceModel.rebuild`), so the C# model's old "not this one = genre fine" beliefs never come back. Fingerprint stats are recomputed over all tracks.
- Tests: C#-shaped fixtures (System.Text.Json web defaults, BOM, enums as strings) → 1 run, 6 votes, reggae belief < .4 after rebuild, re-import says "Nothing new"; backup round trip between two engines gives the same seen set and beliefs.
- The flaky playoff test asserted that a "More from…" song made the final 30, which depends on ranking. It now asserts the extras were fetched during the playoff (0/10 failures).

## Status (2026-12-15, web 1.7: main thread stays free on a phone)
Benchmark (this machine; a phone is about 4–6× slower): fitting the taste model with 320 observations and 5 kernel mixes took 124 ms; scoring 8,000 stocking candidates took 773 ms, all on the page's thread.
- Within a session, the full kernel-mix selection (5 fits) runs every 8 votes (`TasteService.RefitEvery`). In between, the chosen mix is refit once. `next()` with 312 votes of history: median 94 → 48 ms, p90 102 → 81 ms (`tests/bench_next.mjs`). Like rates are unchanged within noise (sim: 67/63 % vs 68/64 %).
- A stocking pass scores at most `Prefetcher.MaxScored` = 600 candidates (new-genre songs first, the rest a random sample) and yields to the page every 40.
- Reaction times come from the input event's own `timeStamp` (tap, key, swipe), not from when the handler ran. Before, a busy moment made gut calls look slower, and reaction time is a learning signal.

## Status (2026-12-15, web 1.6: installable, works offline)
- `manifest.webmanifest` + icons (app/icons: two offset ink discs on blue; maskable variants) → "Add to home screen", opens standalone.
- `sw.js` is **generated** by `node tools/build-sw.mjs` from `tools/sw.template.js`: it precaches the app shell (index.html, manifest, app/**, engine/**) as one version named by a content hash. Fetches of shell files are served from that cache; everything else (Deezer JSONP, Apple, previews, probe/) goes to the network untouched.
- Updates: a new deploy installs in the background (checked on load and every 30 min). The page activates it only on the setup screen (not mid-session), then reloads once. The very first install never reloads.
- **Rule: after changing any shipped file, run `node tools/build-sw.mjs`.** `tests/sw.test.mjs` fails if sw.js is stale.
- `?nosw` skips the service worker (debugging).
- UI checks:
  - `tests/ui/offline.py`: installs, goes offline, reloads, starts a session: 23 files cached, works.
  - `tests/ui/update.py`: version A → B switches by itself, one cache left.
- Tests: 44 node tests (`node --test tests/engine.test.mjs tests/port.test.mjs tests/sw.test.mjs`) + smoke + offline + update.

## Status (2026-12-15, web 1.5: visual redesign, "riso gig flyer")
User: "make it look a lot nicer and more design-y, without sacrificing speed".
- Direction: two fluorescent inks (pink #FF4FA3, sunflower #FFD23F) printed on deep blue stock (#1E2A5E), cool paper-white text (#EEF0FA), muted #A3ADD9. Big Shoulders Display (variable, OFL, self-hosted in app/fonts, 35 KB, preloaded, font-display swap) for the wordmark, headlines, mood names, counters and track numbers; system font for body text (nothing to load).
- The one loud element is the sample disc: a solid ink disc, a second ink disc 11×7 px off register beneath it, and a halftone crescent (masked dot pattern). Votes swap the inks (love/hooked = pink over yellow, keep = paper, not this = dim). The beat animates transform only.
- Setup on a phone = mood + Start. "Who's listening", "Steer it", "Time and length", "Region and language" and "Genres" are `<details>` folds. Start is a big yellow pill with a pink offset; the key hint is hidden on touch screens.
- `[hidden]{display:none!important}`: component display rules had un-hidden the match banner.
- The poster face has no arrow glyphs, so vote arrows use the system font.
- Speed: tap → first sample 12–55 ms (4× CPU, demo), same as before. Tests 42/42, smoke clean.
- UI tests: the genre chips now sit in a closed fold, so tests wait for `state="attached"` and open the fold before clicking.

## Status (2026-12-15, web 1.4: first samples preloaded on the setup screen)
User: "a little slow prior to the first load: preload when the page opens".
- `sessions.peek(profileIds, mood, count)` makes the same choice a new session would (same `#choose`, progress 0), without decay, runs++ or serving. It returns samples with their pick trace. Route: `POST /api/warmup`.
- The page warms up 500 ms after open and after any change (settings saved, mood, mode, listener, back to setup). Decoding uses an OfflineAudioContext (44.1 kHz), so no tap is needed; the decoded buffers play in the real context. The hook window is picked during warm-up too.
- Start sends `warm: [{key, trace}]` only if the settings signature still matches. The engine checks the keys are still ready, marks them served at once (so `next` never repeats them) and logs them as picks with mode `…*`. A preload that fails to decode frees its slot (`/lost`).
- Genres: the stored list is returned at once and refreshed in the background (was a JSONP round trip on every page load before the setup screen filled in).
- `tests/ui/first_sample.py` (4× CPU throttle, demo): tap → first sample **530–990 ms → 14–46 ms**.
- Tests 42/42.

## Status (2026-12-15, web 1.3: turned-down genres are not variety filler)
The web 1.2 trace showed 8 likes in 52 samples. The genre cap (3 of 8) kept rotating Cumbia (8 rejections) and Reggae back in, because the stock held about 7 genres, ~70 % of them ones the user was rejecting.
- `dislikedGenres(models)`: belief mean < .4 with evidence ≥ 1, i.e. about 4 "not this one" with no like, or 1 "not this genre". Any listener counts (duo). Softer than a ban (sunk/hated): it fades as votes decay.
- `taste.pick` tiers (`ctx.disliked`): 0 free, 1 genre-capped, 2 turned down, 3 both. A capped genre the listener likes beats a turned-down one as variety filler; turned-down genres still play when nothing else is on hand (trace field `disliked: true`). Without `ctx.disliked` the rule is exactly C# (golden vectors pass). **Lab divergence.**
- Stocking:
  - A turned-down genre's quota is a quarter of the normal one (min 2).
  - Turned-down genres are excluded from every discovery draw. Before, the Adventure bonus made them about as likely as a never-heard genre.
  - `openGenres` = genres with ≥ 2 ready clips not turned down or hated. Goal = round(2 + 6·Range). When short, a charts-only discovery draw takes genres not stocked yet and not turned down, and stocks songs from new genres first (4 clips per missing genre), even if the stock count is already met.
  - `widenIfNarrow()` runs that in the background during a session (at most every 20 s).
- `tests/sim_variety.mjs [sessions] [seeds] [liked genres]` (demo catalog, listener likes N genres at 70 %). Rejected-genre share = samples from a genre the listener doesn't like and has rejected 3+ times.

  | | s1 | s2 | s3 |
  |---|---|---|---|
  | 2 liked, before | 1 % rej, 35 % likes | 25 %, 47 % | 32 %, 46 % |
  | 2 liked, web 1.3 | 1 %, 35 % | 18 %, 50 % | **4 %, 68 %** |
  | 5 liked, before | 0 %, 55 % | 2 %, 61 % | 8 %, 64 % |
  | 5 liked, web 1.3 | 0 %, 55 % | 2 %, 61 % | 7 %, 64 % |

  Broad listeners are unchanged (8.2 vs 8.3 genres heard in s3). The 2-liked listener hears 3.5 genres in s3 because the demo has only 10 genres and they reject 8; the live catalog has ~25, so widening finds new ones.
- Tests 41/41.

## Status (2026-12-15, web 1.2: no hang before the playlist)
User: "a little pause after the final playoff spoils the magic". Trace (PC Firefox): last playoff answer 23:45:39, playlist 23:46:08. The wait was the playlist's artist expansion: up to 6 liked artists × (top songs + related + 3 × related top songs) Deezer JSONP calls, one after another, started only at finish.
- `PlaylistBuilder.gather()` = the network part. It starts at `/playoff`, i.e. as soon as sampling ends, and runs while the listener does the playoff. Seeds run in parallel, related artists in parallel; the Deezer throttle still spaces the requests.
- `build()` waits at most `GatherWaitMs` = 4 s more, then builds from what has arrived (snapshot); the unsampled pool fills any gap.
- UI: if finish takes > 250 ms, a "Building your playlist" screen (pulsing circle, "Finding more like X, Y and N more…" from `GET /api/session/{id}/building`) replaces the frozen playoff screen.
- Test: with 300 ms per catalog call, finish after the playoff makes 0 network calls and returns in < 1.5 s; a catalog that never answers still gives a 30-song playlist within the cap.
- First sample in this trace: 0.44 s (PC). Still to confirm on the phone.
- **Seen in this trace, not yet fixed:**
  1. 44 of 52 samples ran in Guard mode (≤ 1 like in the last 4), and the hit rate was 8 of 52 likes.
  2. The pool held about 7 genres; with genre cap 3 of 8 (Range .65), the cap kept forcing Cumbia (8 rejections) and Reggae back in, because there was too little else to rotate through.

  Fixed in web 1.3.

## Status (2026-12-15, web 1.1: fixes from the first phone trace)
User: "lots of reggae regardless of my choices, lots of Asian music". Trace of 2 runs (no loved/hated genres set, range .5): 28 of 32 votes were NotThis; never KillGenre.
Every sample came from 5 genres: Apple World (labelled "Asian Music"), Reggae, Salsa, Traditional Mexicano, Rap. The playlist then said "Reggae is landing with you (89% fit)".
Causes:
1. **NotThis added +0.3 *success* to the genre** ("song bad, genre fine"). For a user who rejects with ← only, every rejected genre looked loved. That fed discovery's genre weights and the "x% fit" reasons. Now `g` + NotThis = (0, 0.25·w): misses lower the genre's odds.
   **User decision (17:06):** "not this one" must never count as "genre is good". In blind mode you don't know the genre, and this app's users are loath to reject whole genres. That doesn't mean they embrace them. So:
   - Misses never *exclude* a genre.
   - `sunk(g)` now comes only from explicit "not this genre" votes (`genreKills`, ≥ 0.75 vote weight). It fades with the 0.97/run decay: a fast ↓ lasts about 20 runs.
   - Hated chips stay permanent.
   - Killed genres are kept out of the playlist pool too.
   - The repair flag `kills-v1` rebuilds models again to fill `genreKills`.
   - Retracted advice: don't tell users to press ↓; the app has to work for people who never do.
5. **Loved genres always get a place in each discovery draw** (up to k − 2, so two slots stay open). Before, a loved genre missed the random draw, and so the whole first run, in 14 of 40 demo first runs; now 0 of 40. With full stocking, a loved genre is about 16 % of samples (Range .5): present, not dominant.
2. **First-pass lock-in.** One discovery pass draws k = 2 + 6·range genres (5 here) × up to 100 chart songs. The pool then stays ≥ need×2, so discovery never ran again. Fix: genre quota on the ready clips, `genreShare(range)` = 35 % (one lane) … 15 % (all over the map) of the target. Over-quota ready clips are evicted (protected ones kept); the stocking workers reserve quota per genre; discovery runs whenever the *quota-fitting* pool is < need×2.
3. **Apple mapping:** African (2), Asian (16) and Indian (81) all used Apple "World" (19), a grab-bag (Hawaiian, Irish, klezmer, Tchaikovsky) drawn 3× as often. Soul & Funk (169) shared R&B's chart. These are removed, so they now use Deezer charts.
4. **8–10 s to the first sample on the phone**, even with 80 clips ready. Likely cause: four loadSample calls each ran the 28-number fingerprint (FFT over 30 s) on the main thread before the first could play. The fingerprint now runs after queueing, one at a time, 1.5 s apart. Check `client first` in the next trace.

One-time repairs at boot (`repair()` in api.js, recorded in `store.fixes`): `notthis-v2` rebuilds each preference model from the stored run votes (keeps hook tuning; duel nudges are lost, since they aren't stored). `world-chart` removes unjudged tracks and clips from the retired Apple sources.
**Lab divergence (mirror when the lab is next touched):** NotThis genre delta, AppleCharts.FromDeezer, pool genre quota, plus the two web 1.0 playlist fixes.
Tests 37/37 node; smoke clean, first sample 0.3 s on demo.

## Status (2026-12-15, web 1.0: stage 1 engine + solo in the browser)
The web app at https://kesslertomtwo.github.io/HookMe/ runs the whole engine in the page. `?demo` = offline demo catalog (generated tones, separate IndexedDB `hookme-demo`).
- **engine/** (ES modules, no build step, no dependencies):
  - `lang.js` (Lang.cs)
  - `model.js`: track helpers, settings clamps, PreferenceModel/HookTuning/Similarity, `beliefScore` (Selector.Score, means only), `sessionSize`, converge math, `songId`
  - `catalog.js`: Deezer through JSONP (`output=jsonp&callback=`), Apple RSS + iTunes Search through fetch, RegionalCatalog, `browserHttp()` transport
  - `store.js`: AppStore on IndexedDB (`kv` store holds one record per C# JSON file; `clips` store holds the bytes); memory backend for tests; event log capped at 5,000 lines
  - `discovery.js`: TasteService, ContextSignals (Deezer playlists only), Discovery
  - `prefetch.js`: ClipCache, Prefetcher (4 parallel downloads, 2-minute loop + kick)
  - `playlist.js`: builder (taste path), ranker, sequence, sounds-like, playoff pairs, Amazon CSV
  - `sessions.js`: solo + same-device duo
  - `demo.js`: DemoCatalog + WAV generator
  - `api.js`: the /api routes app.js calls, same response shapes
- **app/**: lab wwwroot copied. Changes: api() → engine; clips come from IndexedDB (`clip:KEY`); Amazon CSV and diagnostics download as Blobs; "Two phones", "Join a friend" and the fingerprint check are hidden; YouTube button explains it comes in stage 2. Root `index.html` is the app; `probe/` stays.
- **Not ported (by plan):** classic algorithm (settings force `taste`), two-phone converge (stage 3 relay), calibration, Last.fm, YouTube export, diagnostics zip/report (the button downloads the raw `trace.jsonl`; `lab --diag file.jsonl` reads it).
- **Fixed in the port, still open in the C# lab:**
  1. The taste-path playlist pool didn't filter hated genres or languages, so a genre set to "never" could still fill playlist slots.
  2. The same song from two sources (Apple `it:` and Deezer `dz:`) could appear twice. Now `songId` = artistKey|norm(title) dedupes in Discovery.merge and in the playlist.

  Found by the web smoke screenshot. A test (`tests/port.test.mjs`) fails on the old code.
- Tests: 6 golden-vector + 27 behaviour node tests (33/33), and `tests/ui/smoke_web.py`: Pixel-sized headless Chrome, 2 full runs on `?demo` with a reload in between, CSV download, feedback, history, trace download. No console errors. Time to first sample: 0.4–0.7 s cold, 0.25 s warm (demo).
- **Not yet run against live Deezer/Apple from the browser app.** The sandbox has no network to them. First phone run on the Pages URL is the integration test (checklist below).
- Rounding: C# `Math.Round` is banker's rounding, JS `Math.round` rounds half up. This only touches displayed percentages.

### First phone run checklist (web)
- [x] Pages URL loads; status line goes "discovering music" → "ready (N clips)". If it shows "last error: Deezer unreachable", JSONP is blocked: send the line.
- [x] A full solo run finishes; the playlist has songs; the Amazon CSV downloads. (2026-12-15: 30 songs, 26/30 with ISRC; mostly reggae/dancehall, salsa, 2000s hip-hop, Mary Hopkin ×3, Bob Marley ×3)
- [x] Reload: History still lists the run (IndexedDB kept).
- [ ] History → Export diagnostics → send the `.jsonl` (lab: `--diag file.jsonl`).

## Status (2026-12-15, v0.9: diagnostics)
User asked for logs they can send back to drive iteration.
- `Diagnostics.cs`. **DiagLog** writes JSONL to `logs/trace-YYYY-MM-DD.jsonl`, pruned at 30 days / 20 MB, and never throws. Events:
  - `app_start`
  - `session_start` (settings snapshot, history size, ready pool)
  - `pick` (title/artist/genres/source/lang/fingerprint?, mode e.g. `Focus>Probe`, mu, sd, P(like) per listener, score, capped, genre repeats, pool)
  - `vote` (vote, reaction ms, hook offset, picker, replays)
  - `lost`, `finish` (playlist with score and why), `feedback`
  - `log` (Warning+ from any ILogger via DiagLoggerProvider), `api_error`
  - `client` (browser `error`, `stall` > 500 ms, `first` = time to first sample; rate-limited to 120/h)
- `Acquisition.Pick(..., trace)` explains each pick (`PickTrace`).
- **DiagReport**, per session: radio, "after first like" (share of the next 8 picks in the first liked genre; this is the user's v0.8 complaint, measured directly), capped, lost, median reaction, hooked, feedback. It also reports model calibration (AUC, Brier, reliability bins of predicted P(like) vs actual), like rate by pick mode / source / hook finder, stalls, and the most common problems.
- **DiagExport** `/api/diagnostics.zip` = README + report.txt + summary.json + logs. No secrets (tested with planted token/PIN files). `/api/diagnostics/report` shows the text.
- UI: "How did this run feel?" (12 tags + note) on the results screen, stored in `RunRecord.Feedback`, plus Export buttons on results and History.
- Runner: `--diag <zip|folder|jsonl>`.
- Tests 107/107 (6 new DiagTests), 17/17 JS. Browser smoke clean; export verified in demo.
- `CalibrationTests.Service_gathers_playlists...` failed once ("clips are protected while pending"), then passed 3/3. It's timing-sensitive; watch it.

### When the user sends a diagnostics zip
1. `--diag` it.
2. Check AUC (< 60 % means the taste map isn't learning their taste, so look at fingerprint trust / kernel mix), "after-1st-like" (>= 5/8 = radio station again), like rate Probe vs Focus (Focus should be clearly higher), hook finder v1 vs v2, stalls (prefetch too slow), problems.
3. Cross-check against feedback tags.

## Phone-only version (GitHub Pages): plan
User created a GitHub account (2026-12-15). The phone-only build means porting the server to the browser: catalog, taste GP, acquisition, playlist and storage (IndexedDB). YouTube moves to Google Identity Services token flow with a "Web application" OAuth client whose origin is the Pages URL. The C# stays as the reference; golden vectors from the C# tests cross-check the JS port.
**Phone check result (2026-12-15, Android Firefox 162, from https://kesslertomtwo.github.io/HookMe/): everything needed works.**
- Deezer API works via JSONP only; direct fetch is blocked (no CORS).
- Deezer and Apple previews fetch and decode in Web Audio, so fingerprint and hook finder can run on the phone.
- Apple RSS charts and iTunes search work by direct fetch.
- OfflineAudioContext, IndexedDB (10.7 GB quota) and service worker are all available.
- The "0 KB" in the probe is a display bug: decodeAudioData detaches the buffer before byteLength is read.
- Repo: github.com/kesslertomtwo/hookme (public, Pages from main / root). Claude can push via the GitHub app; Pages/settings API is not reachable.
- Not possible on a static site: two-phone Converge (needs a relay server). Same-phone duo works.
**Blocker to verify first (done, see above):** a static site can only use services that allow browser access. `probe/index.html` tests Deezer (direct + JSONP), Apple RSS/search, preview decode via fetch, OfflineAudioContext and IndexedDB on the user's phone. Port only after its results.
- If preview decode fails (no CORS on audio): fall back to plain `<audio>` playback (works without CORS), with no in-browser fingerprint or hook finder on phone. Use the deterministic 30 %-in window and crowd hook marks. The taste map then runs on metadata + playlists ("no sound" sim row: 47/60/67 %).

## Status (2026-12-15, v0.8: variety fix, "it feels like a radio station")
User feedback: one liked reggae song, then half the samples were reggae/reggaeton. One R&B pick, then half were R&B.
Cause: the taste map exploits too early (focus straddle right after the probes), and the classic Range genre penalty was lost in the rewrite.
Fix, all in `Acquisition.Pick`, with `Context` now carrying RecentGenres, Range and an Rng:
- **Genre cap:** a genre may take at most `GenreCap(range)` = 4 (one lane) … 2 (all over the map) of any 8 consecutive samples. The cap is hard unless every candidate is capped.
- **Soft repeat penalty:** (0.05 + 0.1·range) per recent same-genre sample.
- **Explore mix:** in Focus/Explore, a pick uses Probe scoring with chance `ExploreChance` = (0.55 − 0.6·progress)/(1 + history/40), clamped 0.08–0.55, × (0.6 + 0.8·adventure). The fun guard is never diluted. The mix is high early in the first run and fades with history.
- Genre kernel: WGenre 0.35 → **0.25** (shipped; all v0.8 numbers below are at 0.25). 0.15 was rejected: it broke the no-sound fallback (62 → 43 % in session 3).

Simulator (16 users). New metric **radio** = top genre's share of the first 16 samples; random play ≈ 27 %.
| | radio s1 | solo bangers s1/s2/s3 | converge s1/s2/s3 |
|---|---|---|---|
| v0.7 | 43 % | 62/75/83 % | 65/75/82 % |
| v0.8 | 30 % | 58/73/79 % | 72/80/82 % |
Cost: about 3 points of solo banger rate for a first run that feels like discovery. The no-sound/no-playlist fallback is weaker (s3 62 → 45 %). The real app always has sound analysis, so accepted; revisit if the Fingerprint check shows sound is weak.
Tests: 101/101 C# (new `One_like_does_not_turn_the_run_into_a_radio_station`), 17/17 JS, solo browser smoke clean.

## Status (2026-12-15, v0.7: taste map: the algorithm rework)
User asks:
- Make the algorithm "10x better" for both halves (Hook and Converge).
- Find more signal (playlists, taste relationships).
- Use out-of-sample playlists to discipline the speculative fingerprint.

**Taste map** (`Settings.Algorithm = "taste"`, default; `"classic"` keeps the old path):
- `window.js describeClip`: 28-number fingerprint, layout in `AudioDescriptor.cs`, Version 1.
  - 1024-pt FFT at ~11 kHz, hop 512.
  - 26 mel filters → MFCC 1–12 means + MFCC 1–4 std.
  - Tempo (onset-envelope autocorrelation, 60–180 BPM), dB loudness, p90–p10 dynamics, centroid mean/std, flatness, 85% rolloff, <200 Hz and >3 kHz ratios, onset rate, Krumhansl major−minor, chroma entropy.
  - Silence frames skipped.
- Computed by the browser for every played sample (`needsAudio`) and by an idle queue (`/api/analysis/todo` → `POST /api/analysis`; OfflineAudioContext at 22 kHz, so no user gesture is needed).
- Stored raw on `Track.Audio`. Standardized via running `FeatureStats` (Welford, clamp ±4), then multiplied by calibration weights.
- `Signals.cs`: crowd context per artist = sparse vector:
  - `pl:{deezer playlist}` from `/artist/{id}/playlists`
  - `w:{title word}` at 0.3
  - optional Last.fm `ar:{similar}` (match) and `tag:{tag}`
  - Stored in `artist-context.json` and refreshed after 30 days. Enriched per Prefetcher pass (favourites first, then upcoming clips; max 25).
  - "Often playlisted with X" candidates come from `/playlist/{id}/tracks`.
  - ListenBrainz skipped: 2026 auth requirement on metadata lookup, and mbid-mapping was removed.
- `TasteGP`: exact GP regression with Cholesky.
  - Kernel = AudioVar·RBF(ℓ² = 0.25·d) + MetaVar·(0.35 genre-Jaccard + 0.35 same-artist + 0.1 pop-RBF + 0.1 era-RBF + 0.1 same-language + WContext·crowd-cosine), times a mood factor (same 1, Any .85, other .7).
  - Reward: Hooked 1, Love .75, Keep .4, NotThis −.5, KillGenre −.9, Skip −.15.
  - Noise: .12·(.6 + .8·rt/clip), Skip .6, ×(1 + .15·runsAgo).
  - Prior from settings: −.15, +.3 loved genre, popularity fit.
  - Max 320 observations.
  - `Fitted` = after ≥12 votes, choose the kernel mix (sound/meta/crowd) with max log marginal likelihood among 5 candidates plus the defaults.
- `Acquisition`:
  - Probe (fraction (.15 + .2·adventure)/(1 + history/60): σ + .3μ, skip μ < −.45)
  - Focus (straddle (1.2 + .8·adv)σ − |μ − bar| + .4μ, where bar = K-th best μ ≥ .25)
  - Guard (≤1 positive in the last 4 → μ − .3σ)
  - Explore (5 positives in a row)
  - Batch diversity by fantasizing.
  - Duo: soft-min (t = .15) of both GPs.
- `PlaylistRanker`: LCB μ − 0.3σ, MMR λ = .15 (kernel similarity), ≤2 per artist, flow arc (peak at ~2/3, artist spacing with look-ahead), "Sounds like X, which you loved".
- Converge match = .5·agreement + .5·**overlap** (cosine of both P(like) vectors over ≤400 known songs), plus **shared bangers found** (P_A·P_B ≥ .5). Cached per vote count.
- Prefetcher stocks by UCB μ + .8σ (taste map), ≤2 per artist.

**Simulator** (`tests/HookMe.Tests/Sim.cs`, `-- --sim N`): 1,800 songs in a hidden 8-D style space (12 styles), 6 coarse genres (15% mislabelled), 28-D noisy linear fingerprint view, 400 crowd playlists (70% one style, 30% two, 10% stray). Listeners like 2 styles, plus artist quirks, popularity taste and vote noise. Banger = top 8%. 32 samples per session.

| SOLO banger rate (fun) | session 1 | session 2 | session 3 |
|---|---|---|---|
| Random | 8% (28%) | 7% | 8% |
| Classic (v0.6) | 14% (30%) | 19% (36%) | 21% (39%) |
| **Taste map** | **62% (49%)** | **75% (64%)** | **83% (61%)** |
| …without playlists | 63% | 69% | 74% |
| …sound 5× noisier | 55% | 59% | 74% |
| …no sound at all | 46% | 63% | 68% |
| …no sound, no playlists | 30% | 45% | 62% |

| CONVERGE joint banger rate (both liked while sampling) | s1 | s2 | s3 |
|---|---|---|---|
| Classic | 11% (10%) | 15% (16%) | 21% (16%) |
| **Taste map** | **65% (27%)** | **75% (36%)** | **82% (38%)** |

- Taste map vs classic: about 4× the bangers in solo and about 4–6× in converge. Versus random: about 8–10×. Fun while sampling up from about 30% to about 50–64%. **Not literally "10×" over classic; reported as measured.**
- Tuning: length-scale 0.5 → 0.25, caution .5 → .3, diversity .25 → .15. Chosen on world seed 7, held-out seed 3: 55% → 66%.
- A fixed crowd weight hurt when sound was clean, so it's now chosen per listener (marginal likelihood).
- **Caveat:** the simulator encodes the assumption that clip sound and playlist co-occurrence relate to taste. The **fingerprint check** tests that on real data.

**Fingerprint check** (`Calibration.cs`): about 24 Deezer playlist searches (chill … disco), up to 15 distinct-artist tracks each. Clips are downloaded in batches of 12, protected, fingerprinted by the browser, then deleted.
- AUC: P(same-playlist, different-artist pair closer than a cross-playlist pair). Raw, weighted and genre-label baselines.
- Per-dimension Fisher weights are learned on half the playlists and scored on the other half (held out).
- Sound trust = .1 + (AUC − .5)/.25·.7, clamped .1–.8. It sets `TasteGP.DefaultParams.AudioVar` and `AppStore.AudioWeights`.
- Calibration songs are never sampled and never playlisted.
- Demo run correctly reported no signal (52%) for random demo tones.
- **To do on the user's PC: run it on real music and record the numbers here.**

Tests: 100 C# + 17 JS. Simulator regression test: taste map > 2.5× classic, and > 35% bangers.

## Status (2026-12-15, v0.6: Converge, two phones)
- Modes on the setup screen: Just me / **Two phones** (converge) / Two on this device (WASD).
- Two phones: the host starts and gets a 4-digit **join code**. The partner phone uses *Join a friend*, then picks or adds its profile. Audio plays on the host only. The host posts `now {key, offset}` per sample; the partner polls `GET /api/session/{id}/now` every 250 ms and votes with its own profile. The host polls every 300 ms and counts partner votes (no double posting). A partner Hooked vote without an offset uses the host's offset.
- **Match**: `Convergence.Compute` = 60% this session's agreement (same reaction, skips ignored) + 40% `Similarity.Between`. Stored per pair in `pairs.json` (`PairPoint`), so results say "up from 48%" or "48% → 71% over 3 sessions". The live line shows "finding out…" until there are 3 shared reactions.
- **Bridge artists** (`Discovery.BridgeAsync`): related to both people's top artists, or one person's favourite related to the other's. Added to the pool whenever 2 profiles are active. Playlist reason: "A bridge between your two tastes".
- Verified with two emulated Pixel phones over two sessions: 22% → 67% "up from 22%", both phones show the shared playlist, no page errors. 81 C# + 12 JS tests.

## Status (2026-12-15, v0.5: Hooked me + hook finder v2)
- **Hooked** vote (user idea, "Super Like"): double-tap on the circle / gold button / H (P2: E). It's Love ×1.5 on beliefs, goes first in the playlist ("It hooked you"), and stores a **HookMark** (profile, offset seconds) in `hook-marks.json`.
- Gesture change: single tap no longer replays (it would fire before a double-tap). **Press and hold** replays now. Replays are counted and sent with votes.
- **Hook finder v2** (`window.js pickHook`): 10 frames/s; chroma from 1024-pt FFT at ~11 kHz (55 Hz–4 kHz); repetition = best diagonal-stripe match (1 s path, ≥1.5 s lag) in the self-similarity matrix. Window features:
  - repeat (min-max in clip)
  - energy (top 12 dB of clip)
  - lift (first second vs previous 3 s, +6 dB = 1)
  - activity (min-max)
  - brightness (min-max)
  - Default weights: .45/.2/.15/.1/.1.
  - First try used min-max for energy too. That made "louder" binary, so a loud non-repeating burst beat a repeated riff. Fixed by switching energy and lift to dB.
- **Learning** (`HookTuning.Record`): v2 windows only. Reward on positive votes only: Hooked = 1; Love = .4 + .6·speed; Keep = .2 + .5·speed; +.1 per replay. Update rule `w += 0.1·(r − baseline)·(f − 0.5)`, floor 0.02, then renormalise.
- **A/B**: `Settings.CompareHookFinders` (default on) sends 50% of samples to v1. `PickerStats.Score` = reward per sample, per picker (v1/v2/crowd/cached), shown on the setup screen.
- **Similar listeners** (local profiles for now): `Similarity.Between` = cosine of (mean − .5) over shared g/a/l features with evidence ≥1, × n/(n+5), floored at 0.
  - `SessionService.Crowd` ranks hooked tracks by min(.2, .12·Σsim) and gives the hook offset from the most similar marker. They enter a session **only through reserved slots**: up to max(1, planned/5) per session, best match first, after this listener's own vetoes; extras wait for a later session. (A plain score boost was tried first; with 10 crowd hooks they took 5–8 of 13 samples, which crowded out discovery.)
  - Hooked clips stay cached (Prefetcher.Protected + FinishAsync) until every profile has heard them. Capped at the 200 most recent.
- **Product path**: hook marks are `{track, seconds, profile}`, with no audio, so a shared cloud "crowd hooks" service can be added later without redistributing clips.
- Verified: Pixel 7 emulation with double-tap/hold/swipes → 10 Hooked, 4 replays, 15 v2 / 17 v1 samples, 10 hook marks, weights moved. 75 C# + 12 JS tests.

## Status (2026-12-15, v0.4: renamed HookMe)
- Renamed GutCheck → **HookMe** (user's choice; fine with the dating connotation because duo mode doubles as a date/compatibility tool).
- Data folder moves automatically: `%LOCALAPPDATA%\GutCheck` → `%LOCALAPPDATA%\HookMe` (`AppPaths.DataDir`). Env vars are now `HOOKME_DATA/DEMO/LAN`. The Wi-Fi cookie is now `hm_key`, so phones re-enter the PIN once.
- Trademark notes (not legal advice): VIBECHECK is registered in software classes (Vibecheck Technology, Reg 7692049) and VYBE CHECK is pending, so those were rejected. No registered HOOKME was found in a quick search, but dating apps "Hook Me App" and "HookMeApp" use the name, and HOOK is filed for mobile software (Hook Media LLC). **A clearance search is needed before any commercial launch.**
- Product idea from the user: duo mode as a dating tool. Needs remote duo (two phones, shared session) + a compatibility score. Pairs naturally with the phone-only build.

## Status (2026-12-15, v0.3: phone via Wi-Fi)
- User is on Android. Decision: **both**. Wi-Fi mode now (PC serves, phone browses), then a phone-only build next.
- `--lan` / `start.ps1 -Lan` binds 0.0.0.0:5178 behind `LanGate`. Loopback always passes. Other devices need a 6-digit PIN (new each start, printed in console) and get an HttpOnly cookie holding a random key from `lan-key.txt` (survives restarts). 5 wrong PINs = 10-min lockout per IP. `/api` and `/clips` return 401 when locked.
- YouTube OAuth stays PC-only (loopback redirect); `/auth/youtube` from a phone explains that.
- Touch: swipe ↑→←↓ on the play screen, tap the circle to replay, swipe ←/→ in the playoff, vibration on vote, phone layout, textarea fallback for Copy (no Clipboard API on plain http).
- Console: ASP.NET request logging set to Warning so the PIN isn't buried.
- Verified as an emulated Pixel 7 on a non-loopback address: PIN flow, 32 swiped votes, playoff, playlist, copy; no page errors. 64 C# + 6 JS tests.

### Phone-only build (next): open questions
- Hosting: a claude.ai artifact can't do it, because its sandbox blocks outside fetches and remote audio. Plan: static web app on **GitHub Pages** (needs the user's GitHub account).
- Browser-direct sources: Apple RSS is reportedly CORS-open (unverified for topsongs). Previews play in `<audio>` without CORS, but best-window analysis needs CORS, so we'd fall back to a fixed hook offset if it's missing. Deezer has no CORS → JSONP. iTunes Search supports JSONP.
- Storage moves to IndexedDB on the phone. YouTube needs a Web OAuth client (GitHub Pages origin), a different setup from the desktop client.
- Logic to port to JS: Preference, Selector (incl. Beta sampling), Discovery, Playlist builder, Lang. Keep the C# version as the reference and share test vectors.

## Status (2026-12-15, v0.2: region + language)
- User feedback on the first live run: works, but too much Spanish-language music (American living in Costa Rica).
- Cause: Deezer localises genre charts by the caller's IP. Fix: a **Music region** setting (default US). Genre charts now come from Apple's per-country Top Songs feed (`itunes.apple.com/{cc}/rss/topsongs/limit=N/genre=G/json`, previews included) and fall back to Deezer if Apple fails or the genre isn't mapped (the status line shows "used Deezer").
- **Languages** filter + `l:{lang}` learned feature. `Lang.Detect` is a title/album heuristic (stopwords, accents, script); one-word titles → "?". The option "allow unknown" is on by default; turning it off can empty the pool, so the UI warns and an empty session returns to setup with a message.
- Artist identity is now the normalised name (`Track.ArtistKey`), so Apple and Deezer copies of one artist share a belief. Old model files migrate once (`MigrateArtistKeys`, flag `ArtistKeysV2`).
- One-time upgrade purge removes unjudged tracks that came from IP-localised Deezer charts (`Maintenance.PurgeIpCharts`, flag file `upgrade-region-v1.flag`).
- Genre names are requested in English (Accept-Language header).
- 59 C# + 6 JS tests pass. Apple feed parsing is tested against the documented legacy-RSS shape but **not yet against the live feed**. If the status line shows "Apple charts unavailable", open the feed URL for the region in a browser and send the first lines.
- Apple genre ids I'm less sure of: Metal 1153, Brazilian 1122, World 19 (used for African/Asian/Indian). A wrong id gives an empty feed, which falls back to Deezer.

## Status (2026-12-15, v0.1)
- Working end-to-end in demo mode: setup → adaptive sampling → playoff → playlist → exports → history.
- 43 C# tests and 6 JS tests pass. A headless-Chrome UI run (13/13 samples, playoff, results, history) shows no console errors.
- **Not yet run against the live Deezer/Apple/YouTube APIs**: the build sandbox had no network access to them. First live run on the user's PC is the real integration test (see "First live run checklist").

## Scope decided with the user
- Personal tool first; keep a product path open.
- Playlist targets: **YouTube** (direct, official sources preferred) and **Amazon Music** (CSV for Soundiiz/TuneMyMusic, since Amazon has no public playlist API).
- PC only. Touring filter deferred to v2.
- Accepted design changes: one keypress per sample (4 votes), reaction time as signal, Familiar↔Adventurous slider, Popularity + Range sliders instead of two overlapping popularity sliders, mood pick, playoff, why-this-track, duo mode, no cookie scraping.

## Architecture
- `src/HookMe` ASP.NET Core minimal API (.NET 10, RollForward=Major), **no NuGet packages** (nuget.config clears sources). Binds to 127.0.0.1:5178.
- Storage: JSON files in `%LOCALAPPDATA%\HookMe` (`AppStore`, atomic writes, a corrupt file is kept as `.corrupt-*`). Swap for SQLite for the product.
- UI: vanilla JS in `wwwroot` (`app.js`, `window.js`). Web Audio decodes each clip and picks the best window client-side, then posts the offset back so it's cached.

| Module | Role | Tests |
|---|---|---|
| Models.cs | Track, Settings, Profile, RunRecord | via others |
| Preference.cs | Beta stats per feature (g/a/p/e/l) per mood + global; vote deltas; reaction weight; decay; artist-key migration | PreferenceTests (9), ArtistKeyTests (4) |
| Selector.cs | Thompson scoring, sliders, least-misery duo, diversity Pick, SessionSize | SelectorTests (8) |
| Catalog.cs | DeezerCatalog (throttle 120 ms, quota retry, 6 h chart cache, artist/track search), ItunesPreviews fallback, AppleCharts (regional feed), RegionalCatalog (Apple charts → Deezer fallback, am: id → Deezer id by name, ISRC via Deezer search) | CatalogTests (5), AppleChartTests (2), RegionalCatalogTests (4) |
| Lang.cs | Language guess + settings filter | LangTests (5) |
| Store.cs → Maintenance | One-time purge of IP-localised chart tracks | UpgradeTests (1) |
| Discovery.cs | Genre weighting by Adventure; Range → genres per pass; related-artist expansion | DiscoveryTests (4) |
| ClipCache.cs | Disk clips, 403 → refresh preview, size cap, eviction policy | ClipCacheTests (4) |
| Prefetcher.cs | Background stocking at 2.5× session size; evicts unwanted; protects open-session clips | SessionTests (prefetch, protection) |
| Sessions.cs | Start/Next (adaptive)/Vote/Lost/Playoff/Duel/Finish | SessionTests (full flow) |
| Playlist.cs | Builder (liked first, expansion, pool), why text, playoff pairs, Amazon CSV | PlaylistTests (3), ExportTests (1) |
| YouTube.cs | PKCE loopback OAuth, DPAPI token, quota ledger (Pacific day), official-source scoring | YouTubeTests (5) |
| DemoCatalog.cs | Offline catalog + generated WAV previews (`--demo`) | used by integration tests |
| wwwroot/window.js | v1 picker (RMS + onset flux) and v2 hook finder (FFT, chroma, self-similarity repetition, dB energy/lift, weighted features) | tests/js (12) |
| Preference.cs → HookTuning, PickerStats, Similarity | Per-listener hook weights + A/B scoreboard; listener similarity | HookedVoteTests (2), HookLearningTests (2), SimilarityTests (1) |
| Convergence.cs, Sessions.cs → Join/Now/Match | Join codes, live now-state, match math, pair history | ConvergenceMathTests (2), JoinTests (4) |
| Sessions.cs → Crowd, CrowdKeep | Crowd hook boost/offset, keep hooked clips for others | CrowdHookTests (5) |
| LanGate.cs | Wi-Fi mode PIN gate, LAN address listing | LanGateTests (5) |
| Program.cs / app.js | Wiring and UI (keyboard + swipe) | tests/ui/smoke_ui.py (headless Chrome, demo mode); tests/ui/smoke_phone.py (Pixel 7 emulation, Wi-Fi mode) |

**Untested behaviours to cover next:** Windows DPAPI branch (only testable on Windows), YouTube `ExportAsync` HTTP sequence (fake-handler test still to write), token refresh and 7-day-expiry path, Amazon CSV endpoint's lazy ISRC fill, client duo-mode timing.

## External facts (checked 2026-12-15)
- Spotify: preview URLs, Recommendations, Audio Features/Analysis and Related Artists removed for new apps on 2024-11-27. Since Feb 2026 Dev Mode requires Premium; renamed the "Personal" tier (non-commercial) in Dec 2026. → Not a sample source. It could be a playlist target later (Premium + your own app).
- Deezer: public read API (no auth) gives charts, related artists, `rank`, `nb_fan`, 30 s `preview`, `isrc` on /track. Preview URLs are signed and **expire**, so download promptly and refresh on 403. New app registration (OAuth) was disabled mid-2025.
- Apple iTunes Search API: free, no key, `previewUrl` (m4a), about 20 calls/min.
- YouTube Data API: 10,000 units/day; search 100, insert 50. Refresh tokens for External + Testing apps expire after 7 days.
- Bandsintown: app_id is granted on request. Ticketmaster Discovery is the self-serve fallback (terms not yet checked). For v2 touring.
- Amazon Music: no public playlist/catalog API. Bandcamp: no public API.

## Tuning constants (where to change)
- Vote deltas: `PreferenceModel.Delta`. Reaction weight 1.5 − 0.6·(rt/clip), clamped 0.6–1.5.
- Score: 0.75 × weighted feature beliefs (genre 0.35, artist 0.35, pop 0.1, era 0.1) + 0.25 × popularity fit.
- Adventure: evidence scale k = 1 → 0.3; unknown-feature mean 0.38 → 0.62.
- Diversity: 0.3 per repeated artist; Range × 0.12 per repeated genre (classic). Taste map: genre cap 4→2 per 8 samples by Range, (0.05+0.1·Range) per repeat, explore mix `Acquisition.ExploreChance`.
- Decay 0.97 per run. A genre is "sunk" (cache evicts it) at mean < 0.25 with evidence ≥ 3.
- Overstock 2.5×, minimum 40 clips. Cache cap 250 MB. Default budget 2.5 min ≈ 32 samples of 4 s.

## Lessons learned
1. **In-flight counting (client):** the sample being judged was in neither `done` nor `queue`, so a session ended one short. Fix: count a sample as done when it leaves the queue. Any future pipeline stage needs to be in the in-flight sum.
2. **Cache eviction vs open session:** the background pass treated judged (Seen) clips as unwanted and deleted them before the playoff replayed them. Fix: `Prefetcher.Protected` = clips served by open sessions. Rule: eviction must never touch what a live session may still play.
3. A clip that fails to decode must free its slot (`/lost`), or the session silently shrinks.
4. C# multi-line raw strings need the opening `"""` on its own line; single-line raw strings are fine for JSON.
5. Offline build: an empty `<packageSources><clear/>` keeps restore from contacting nuget.org. The test project uses a tiny reflection runner instead of xUnit. Moving to xUnit later is mechanical.
6. `InvariantGlobalization` turns `P0` into "81 %"; format percentages by hand.
7. In PowerShell, `$args` is automatic, so never assign to it (start.ps1 uses `$runArgs`).
9. Windows blocks scripts from a downloaded zip (Mark-of-the-Web + RemoteSigned policy): `Get-ChildItem -Recurse | Unblock-File` once. README documents it.
10. Track caches `ArtistKey`/`Language` in private fields. A `with` expression copies them, so never `with { Title = ... }` or `with { Artist = ... }` on a track whose Language or ArtistKey was already read. Build a new Track instead. (Tests only do it on fresh tracks.)
11. A filter that can exclude everything needs a visible "nothing matched" path. The client now checks `done === 0` and returns to setup.
13. Social proof as a score boost snowballs: a few shared hooks took over sessions. Use a capped quota instead (found by a test that repeated 15×).
12. Deezer charts follow the requester's IP, so a `country` parameter can't change them. Any regional feature needs a source that takes the country explicitly (Apple RSS).
15. Log *why* a choice was made at the moment it's made (mode, mu, sd, P(like)). Reconstructing it later from votes is impossible, and the calibration check needs the prediction as it was.
14. A model that is right on average can still feel wrong: one vote shouldn't change the whole next screen. Measure the felt experience (the radio metric) alongside accuracy, and keep variety rules outside the model so tuning the kernel can't silently remove them.
8. .NET 8 left support in Nov 2026. Target .NET 10 LTS.
16. Look at the result screen, not just the test counts. The web smoke screenshot showed a hated genre and a duplicate song in the playlist; every unit test was green. A filter applied where samples are chosen also has to apply where the playlist is filled.
17. A test written for a bug has to fail on the old code first. The first version of the hated-genre test passed on the buggy code, because the leak only happens when tracks enter the pool *before* the setting changes (the background pass runs at page load).
19. A vote's meaning has to survive users who use only some of the buttons. Infer genre dislike softly from misses (lower odds), and exclude only on an explicit choice. "Not this one = genre fine" assumed people would press "not this genre" for genres; this user never did, and the model concluded the opposite of the truth.
21. Gate pushes on the test result: `node --test … | grep -q '^# fail 0' && git push`. A `grep -E` that prints the failure still exits 0, so a `&&` chain after it pushed a red build once.
23. Measure what a steering feature *feels* like, not just whether it fires: "More like this" passed its first test while giving the same artist 2.4 of the next 6 samples. Cap per-artist over the whole lean, not per batch.
24. A feature that only takes effect after the queue drains feels broken. The page decodes up to 4 samples ahead, so mid-run steering has to hand the unplayed ones back (`requeue`).
22. Run a flaky test many times and measure before "fixing" the test. The flaky "It hooked you" assertion was hiding a product gap: a loved genre could miss the whole run.
20. Variety rules at pick time can't fix a lopsided *pool*. Put the same variety constraint where the pool is stocked (quota), or the first discovery draw decides every run after it.
18. Same song, two keys: Apple (`it:`) and Deezer (`dz:`) list the same recording separately. Identity for "same song" = artistKey + normalised title, not the catalog key.

## First live run checklist (user's PC)
- [ ] `.\start.ps1 -Test` passes on Windows (covers the DPAPI branch).
- [ ] `.\start.ps1` → status line reaches "ready (N clips)". If "last error" mentions Deezer, check whether api.deezer.com answers in a browser.
- [ ] Samples sound right, and the best window lands on a chorus more often than not.
- [ ] Amazon CSV imports through Soundiiz/TuneMyMusic.
- [ ] YouTube connect + export. Check that "Topic" channel matches dominate.

## Backlog
- v2: touring filter (Bandsintown app_id request; Ticketmaster fallback), country from Settings.
- Spotify as a playlist target (Personal tier, Premium).
- Optional Last.fm tags (richer genres than Deezer's ~25).
- History stats: taste drift per mood, "your fastest loves".
- Export M3U with preview links.

## Product path (not started)
- Replace JSON store with SQLite or Postgres; per-user auth; hosted backend.
- Legal read needed on caching previews: Deezer and Apple terms are written for streaming/promotional display. A hosted product probably can't keep a shared clip cache and should cache per device instead.
- Spotify's Personal tier is non-commercial, so a product would need Spotify's business tier or drop Spotify.
- YouTube: Google verification of the OAuth app plus a quota increase request.

## Handoff inputs (everything this session relied on)
Updated 2026-12-16 (web 3.3). **The GitHub repo kesslertomtwo/hookme is the full handoff**: clone it, read PLAN.md, then this file (newest status first).
| Input | Status |
|---|---|
| Repo root: PLAN.md, LEDGER.md (this), README.md, YOUTUBE_SETUP.md (web client guide), index.html + app/ (UI, fonts, icons), engine/ (browser engine), sw.js + tools/ (generated offline cache: `node tools/build-sw.mjs`), manifest.webmanifest, tests/ (node tests, fixtures, ui/*.py incl. profiles.py, sim_variety.mjs, bench_next.mjs), probe/ | **needed** |
| User's 20-item enhancement menu (2026-12-15 20:07) and his order (see web 2.3 status) | **needed** |
| relay/ (Worker, Durable Objects Room + SyncBox, dev server, tests), .github/workflows/relay.yml, tests/sim_group.mjs, engine/group.js, engine/sync.js, app/room.js, tests/ui/room.py, tests/ui/sync.py | **needed** |
| Live relay https://hookme-relay.kessler-tom-two.workers.dev (Cloudflare account kessler.tom.two@gmail.com; GitHub secrets CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID) | **needed** (the app's default relay) |
| lab/: C# reference app + simulator. Several web fixes are not mirrored there (see "Lab divergence" notes in web 1.0–1.3) | **needed** (algorithm reference; no new user features) |
| User's phone/PC traces and CSV from 2026-12-15 (hookme-trace-…1657.jsonl, …1746.jsonl, HookMe_2026-12-15_1653.csv) | reference only (findings summarised in web 1.1–1.3) |
| User decisions 2026-12-15: browser app is the main app; C# = lab; relay for 2–5 people; "not this one" must never mean "genre is good" (blind mode; people are loath to reject genres); preload on page open; nicer design without losing speed; keep improving autonomously | **needed** (recorded in the status sections) |
| Cloudflare free-tier facts, API research, trademark checks | reference only |
| HookMe.zip deliveries v0.1–v0.9 | not needed |
| Other projects (WorkdayEibBuilder, data-conversion business) | not needed |

### Working rules for this repo
- Gate every push: `node --test tests/engine.test.mjs tests/port.test.mjs tests/sw.test.mjs | grep -q '^# fail 0'` and `python3 tests/ui/smoke_web.py /tmp` (+ offline.py, youtube_flow.py). All UI tests: smoke_web offline update youtube_flow kid_mode profiles undo seeds share presets more_like match_card media_session room sync (room.py and sync.py need `npm install` in relay/) (each exits non-zero on failure; smoke_web prints `errors: []`). Push to `main`; Pages serves https://kesslertomtwo.github.io/HookMe/ (capital H/M).
- After changing any shipped file: `node tools/build-sw.mjs` (sw.test fails otherwise). Bump `VERSION` in engine/model.js per release.
- Measure before and after algorithm changes: `node tests/sim_variety.mjs 3 12 2` and `… 3 12 5`; for speed, `tests/ui/first_sample.py` and `tests/bench_next.mjs`.

### Next candidates (not started)
0a. **First real room (3.2):** two phones on the live relay; report preview wait times and anything odd.
0. **User checks on the phone (3.0):** lock-screen/earbud voting with the screen off; "Play on YouTube" link opens the YouTube app; run the Fingerprint check once on Wi-Fi and send the "Copy this summary" text plus the check's line.
1. **User action:** create the YouTube Web client (YOUTUBE_SETUP.md), then a first real export to verify GIS + API on Android Firefox.
2. Stage 3 relay + groups: needs the user's Cloudflare account and token. Group algorithm (soft-min vs veto + champions) should be simulated first; the lab simulator is C# and dotnet isn't available in Claude's sandbox, so consider porting Sim.cs to JS.
3. ~~Diagnostics report in the browser~~ (summary done in 3.0; the full lab report still reads the .jsonl).
4. ~~Fingerprint calibration port~~ (done in 3.0).
5. Mirror the web fixes into lab/ when dotnet is available.

### Web port progress (stage 1)
- [x] engine/taste.js: TasteGP, kernel-mix selection, fantasize, pLike/reward/noise, acquisition (phases, variety rules, trace), N-person joint, overlap, prior. Matches C# golden vectors exactly (`node --test tests/*.test.mjs`).
- [x] engine/catalog.js: Deezer via JSONP, Apple RSS + iTunes search via fetch, region + language
- [x] engine/store.js: IndexedDB. Import from the PC app moved to stage 2.
- [x] model.js (preference) + discovery.js + prefetch.js
- [x] engine/playlist.js (incl. Amazon CSV)
- [x] engine/api.js
- [x] app/ wired to the engine. Manifest + service worker stay in stage 4.
- [x] **Stage 1 done (2026-12-15, user confirmed on phone):** a full solo run on the user's phone from the Pages URL with live Deezer/Apple (checklist under "web 1.0").
- Next: stage 2:
  1. ~~YouTube through GIS~~ (code done in web 1.9; the user still has to create the Web OAuth client)
  2. Diagnostics zip/report in the browser
  3. ~~PC export endpoint + import~~ (done in web 1.8: import reads the PC app's files directly; no PC change needed)

  Then stage 3: relay + groups, with the lab simulator for N = 3–5 first.
Note: `node --test tests/` (a directory) fails on this Node version; pass the files.
Note: lab/Directory.Build.props disables SourceLink git queries; the build failed inside this repo without it.

### Previous handoff table (v0.1)
| Input | Status |
|---|---|
| This repo (`HookMe/`) including LEDGER.md, README.md, YOUTUBE_SETUP.md | **needed** |
| The original concept message (sliders, caching, touring, multi-source) and the Q&A answers (personal first, YouTube + Amazon, PC only, touring later) | **needed** (summarised under "Scope decided" above) |
| API research from 2026-12-15 (Spotify/Deezer/Bandsintown pages) | reference only (summarised under "External facts") |
| Headless UI smoke script `tests/ui/smoke_ui.py` (Playwright, run against `-Demo`) | optional |
| Earlier projects (WorkdayEibBuilder, data-conversion business) | not needed |
