# HookMe

Judge ~30 short music samples on gut instinct and get a playlist that sounds like what you liked. Runs locally on your PC; nothing is exposed to the network (it binds to 127.0.0.1 only).

## Run it
Requires the .NET 10 SDK: `winget install Microsoft.DotNet.SDK.10`.

```powershell
.\start.ps1          # real catalog (Deezer previews, Apple fallback)
.\start.ps1 -Demo    # offline demo with generated tones, separate data folder
.\start.ps1 -Test    # run the test suites
```

The browser opens at http://127.0.0.1:5178.

**"start.ps1 is not digitally signed"?** Windows marks files from a downloaded zip as untrusted. Unblock the folder once:

```powershell
Get-ChildItem -Recurse | Unblock-File
```

Or skip the script: `dotnet run --project src/HookMe -c Release -- --demo`, then open http://127.0.0.1:5178.

## On your phone (Wi-Fi mode)
Your PC runs HookMe, and your Android phone uses it over the same Wi-Fi.

```powershell
.\start.ps1 -Lan
```

1. The PowerShell window prints an address like `http://192.168.1.23:5178` and a 6-digit **PIN**.
2. If Windows Firewall asks, allow HookMe on **Private networks**.
3. On the phone, open that address in Chrome and enter the PIN. The phone is remembered, so you only do this once.
4. Swipe on the circle: **↑ love · → keep · ← not this one · ↓ not this genre**. **Double-tap = Hooked me**, **press and hold = replay**. The phone buzzes on each vote.
5. Optional: Chrome menu → **Add to Home screen** for a one-tap icon.

Notes:
- Without `-Lan`, HookMe only listens on the PC itself.
- In Wi-Fi mode, other devices are locked out without the PIN, and 5 wrong tries lock that device out for 10 minutes.
- Connect YouTube once **from the PC** (Google's sign-in returns to the PC). After that, exporting works from the phone.
- Your phone only works with HookMe while the PC is on and on the same network.

## Using it
1. Pick a mood, set the sliders, and optionally mark genres to love or never play.
2. **Start listening.** Each sample plays the strongest few seconds of a 30-second preview.
   - **↑** love · **→** keep · **←** not this one (genre OK) · **↓** not this genre · **Space** replay · **Enter** skip
   - Duo mode: the second person uses **W / D / A / S**. A track has to work for both of you ("least misery").
   - Blind mode (default) hides the artist until you vote, so you judge the sound and not the name.
3. **Playoff:** up to 5 A-vs-B tie-breaks between liked songs.
4. **Playlist:** every track comes with a one-line reason. Export options:
   - **YouTube:** created directly in your account; needs the one-time setup in [YOUTUBE_SETUP.md](YOUTUBE_SETUP.md).
   - **Amazon Music:** Amazon has no public playlist API, so HookMe downloads a CSV (title, artist, album, ISRC). Import it with Soundiiz or TuneMyMusic → Amazon Music. The ISRC column makes the matches exact.
   - Per-song YouTube/Amazon search links, and Copy as text.

## Hooked me, and the hook finder
- **Hooked me** (double-tap, the gold button, or **H**; the second player uses **E**) is a super-love. It also records *where* in the song you got hooked.
- The **hook finder** chooses which few seconds of each preview you hear. It scores every window on five things:
  - **Repetition**: does this bit come back? Found with chroma self-similarity.
  - **Loudness**
  - **Lift**: does it open with a kick-in?
  - **Rhythmic activity**
  - **Brightness**
- The weights are personal. Hooks, fast likes and replays pull them toward the windows that worked for you. Dislikes don't count, because disliking a song isn't the window's fault.
- **Fair test:** while "Compare hook finders" is on, half the samples use the old loudness-only picker. The setup screen shows both scores, so you can see whether the new one is actually better for you, and turn the comparison off once it is.
- **Similar listeners:** when one profile gets hooked on a song, other profiles with similar taste get that song nudged up, and they hear it starting at the same spot. Only the track and the position in seconds are shared, never audio. The clip is kept until they've heard it.

## The taste map (the algorithm)
HookMe builds a **taste map** for each listener: a Gaussian-process model that predicts how much you'll like *any* song, and how sure it is. It compares songs three ways:
- **Sound:** a 28-number fingerprint of each preview, computed in your browser while the app is idle: timbre (MFCCs), tempo, loudness, dynamics, brightness, noisiness, bass and treble weight, rhythmic density, major/minor feel, harmonic complexity.
- **Crowd:** which artists appear in the same public playlists (Deezer, no setup). With an optional free Last.fm key, it also uses Last.fm's similar artists and community tags.
- **Labels:** genre, artist, popularity, era, language.

Once a listener has 12 or more votes, the model picks the blend of these three that best explains *their* votes.

**Sampling has three modes:**
- **Probe:** cover different-sounding areas first. This phase shrinks as your history grows.
- **Focus:** test songs right at the edge of "playlist-worthy", since those votes change the playlist most.
- **Fun guard:** after a run of duds, it plays a likely banger. On a hot streak, it explores.

**The playlist** ranks songs by the model's *confident* estimate, spreads them out so it doesn't sound samey, and orders them for flow (build up, peak about two-thirds in, ease out, never the same artist twice in a row). Each song says why it's there, e.g. *"Sounds like Glass by Muse, which you loved"* or *"Often playlisted with Muse"*.

**Converge** models both people at once, aims each sample at where your tastes overlap, and shows the match % plus how many shared bangers it has found.

### Fingerprint check
On the setup screen, **Run the check** (about 10 minutes, with the page open) downloads about 300 previews from roughly 24 public playlists. It tests whether songs people group together actually *sound* closer than random pairs (50% = no signal). It learns which fingerprint numbers matter on half the playlists, scores that on the other half, and uses the result to set how much the taste map trusts sound.

### Optional: Last.fm
Create a free API account at https://www.last.fm/api/account/create and save the key in `%LOCALAPPDATA%\HookMe\lastfm-key.txt`.

### Simulator
`dotnet run --project tests/HookMe.Tests -c Release -- --sim` compares Random, Classic and the taste map on synthetic listeners. Results are in LEDGER.md.

## How it learns (classic parts still in use)
- Every vote updates a belief (Beta distribution) for the track's **genre**, **artist**, **popularity band** and **decade**, both overall and for the mood you picked.
- **Fast answers count more.** A vote early in the clip weighs about 1.5× one given as the clip ends, and 2.5× one given long after.
- Samples are picked by **Thompson sampling**: mostly what's likely to land, plus deliberate exploration.
- Old opinions fade about 3% per run, so one bad night doesn't wall off a genre forever. Genres you mark **never** are a hard rule.

| Slider | Low end | High end |
|---|---|---|
| Familiar ↔ Adventurous | Liked genres and artists' neighbours dominate | Every genre equally likely; beliefs held loosely |
| Music region | Which country's charts discovery starts from (default US) | |
| Indie ↔ Superstar | Low-fan artists, extra hop out from liked artists | Chart regulars |
| One lane ↔ All over the map | Up to 4 of any 8 samples from one genre | At most 2 of any 8 from one genre; repeats penalised |

## Languages
No catalog publishes a song's language, so HookMe guesses from the title and album: common words, accents (ñ, ã, ç…) and scripts (Korean, Japanese, Cyrillic…).
- "Corazón Partío" → Spanish. "Despacito" → unknown (one invented word).
- Pick languages to keep, or none for any. "Allow unknown" stays on by default, because many English one-word titles are unknown too.
- Votes also teach it: skipping Spanish songs lowers Spanish for future picks, even with no filter set.

## Speed: the cache
- Clips are stored on disk at `%LOCALAPPDATA%\HookMe\clips`. The background stocks **2.5× a session's worth** because many will be rejected.
- Clips from rejected tracks or sunk genres are deleted. Clips you've judged are deleted when the run ends. The cache cap defaults to 250 MB (about 500 clips).
- After each run it immediately restocks for the next one, so the first run is the slow one.
- The best-window position computed in the browser is saved with each clip, so a replay is instant.

## Where things are
| | |
|---|---|
| Data | `%LOCALAPPDATA%\HookMe\` (JSON files and clips). Delete it to start over. |
| YouTube token | `youtube-token.bin` in the data folder, encrypted with Windows DPAPI (your user account only) |
| Code | `src/HookMe` (server + `wwwroot` UI), `tests/` |
| Design notes and lessons | [LEDGER.md](LEDGER.md) |

## Sources and their limits
- **Apple iTunes RSS (per-country Top Songs by genre):** seeds discovery from the **Music region** you pick, not from wherever your internet connection is. Previews included.
- **Deezer public API:** charts follow your connection's country, so they're only a fallback. Used for similar artists, artist top tracks and ISRCs. search, genre charts, related artists, 30-second previews; no login. Rate limit about 50 requests per 5 seconds (HookMe stays under it). Deezer closed new developer-app registration in 2025, which only matters for writing to Deezer accounts; HookMe doesn't.
- **Apple iTunes Search API:** fallback previews when Deezer has none. About 20 calls a minute.
- **Spotify / Amazon / Bandcamp:** not used as sample sources. Spotify removed preview links for new apps (Nov 2024), and Amazon and Bandcamp have no public catalog API.
- Preview clips are cached for your personal use only. Check the providers' terms before turning this into a product (see LEDGER.md → Product path).

## Diagnostics (helping improve HookMe)
HookMe keeps an event log in `%LOCALAPPDATA%\HookMe\logs` (30 days, 20 MB max). It records every sample it picked and why, every vote, clips that failed, waits for audio, warnings and browser errors.
- After a run, tap tags under **How did this run feel?** (e.g. "Too samey", "Wrong part of the song"), add a note if you like, then **Save feedback**.
- **Export diagnostics** (results screen or History) downloads one zip: `report.txt` (readable summary), `summary.json` (settings, profile stats), and the raw log.
- The zip contains song names, votes, reaction times, profile names and settings. It never contains sign-ins, keys, the Wi-Fi PIN or audio.
- Developers: `dotnet run --project tests/HookMe.Tests -- --diag path\to\hookme-diagnostics.zip` prints the report.
