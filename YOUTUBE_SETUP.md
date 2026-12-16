# Connecting HookMe to YouTube (one time, about 10 minutes)

HookMe saves playlists to **your** YouTube account through Google's official API. Google requires every app that does this to have its own "client ID", so you create one for yourself. It's free, needs no credit card, and you only do it once. After that, the same ID works on your phone and your PC.

Google renames these console pages now and then. If a name below doesn't match, look for the closest one.

## 1. Create a project
1. Go to <https://console.cloud.google.com/> and sign in with the Google account that owns your YouTube channel.
2. Click the project picker at the top of the page → **New project** → name it `HookMe` → **Create**.
3. Make sure `HookMe` is the selected project afterwards (its name shows at the top).

## 2. Turn on the YouTube API
1. Menu (☰) → **APIs & Services → Library**.
2. Search for **YouTube Data API v3** → open it → **Enable**.

## 3. Set up the consent screen
1. Menu → **APIs & Services → OAuth consent screen**. Newer consoles call this **Google Auth Platform**; click **Get started** if asked.
2. App name: `HookMe`. User support email: yours. Audience: **External**. Contact email: yours. Accept the policy and **Create**.
3. Go to **Audience** → **Test users** → **Add users** → add your own Google address → **Save**.

## 4. Create the client ID
1. Go to **Clients** (older consoles: **Credentials → Create credentials → OAuth client ID**) → **Create client**.
2. Application type: **Web application**. Name: `HookMe web`.
3. Under **Authorized JavaScript origins** → **Add URI** → enter exactly:

   ```
   https://kesslertomtwo.github.io
   ```

   No path, no slash at the end. Leave **Authorized redirect URIs** empty.
4. **Create**. Google shows your **Client ID**: a long string ending in `.apps.googleusercontent.com`. Copy it. (You don't need the client secret; HookMe never uses it.)

## 5. Give it to HookMe
1. Open <https://kesslertomtwo.github.io/HookMe/> → on the setup screen open **YouTube**.
2. Paste the Client ID → **Save**.
3. Make a playlist, then on the results screen tap **YouTube playlist**. Google shows a sign-in window; pick your account. Because the app is yours and unverified, Google warns you: choose **Continue** (sometimes under **Advanced**).
4. Name the playlist → **Create**. It's private; you'll find it on YouTube and in YouTube Music under **Library → Playlists**.

To use it on your other device, either paste the same Client ID there, or move everything with **Your data → Save a backup / Load a backup** (the Client ID travels with the backup).

## If something goes wrong
- **"Error 400: redirect_uri_mismatch" or "origin_mismatch"**: the origin in step 4.3 isn't exactly `https://kesslertomtwo.github.io`. Fix it in the client and wait a few minutes.
- **"Access blocked: HookMe has not completed the Google verification process"**: your address isn't a test user (step 3.3).
- **The sign-in window doesn't appear**: the browser blocked the pop-up. Allow pop-ups for kesslertomtwo.github.io, then tap the button again.
- **"YouTube sign-in expired"**: sign-ins last an hour. Tap the button again.

## Quota, in plain numbers
- Google gives each project 10,000 units per day, reset at midnight Pacific.
- Searching for one song costs 100, adding it to a playlist 50, creating the playlist 50.
- A new 30-song playlist costs about **4,550 units**, so roughly two fresh playlists a day. Songs HookMe has already matched cost only 50, so repeat artists get cheaper.
- HookMe shows the cost before it starts and refuses an export that wouldn't fit. Each device counts its own use, so if you export from two devices on the same day Google may stop you before HookMe does.

## How it chooses the video
For each song it searches YouTube's Music category and prefers, in order:
1. YouTube's auto-generated **"Artist - Topic"** channels (label-supplied official audio)
2. The artist's **VEVO** channel
3. The artist's own channel

It penalises covers, karaoke, live versions, remixes, sped-up/slowed edits and reaction videos, unless the song title itself says "live" or "remix". If nothing official turns up, it skips the song and lists it, instead of adding a fan upload.

*The PC app (`lab/`) uses a different client type (Desktop app); its guide is `lab/YOUTUBE_SETUP.md`.*
