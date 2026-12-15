# Connecting HookMe to YouTube (one time, about 10 minutes)

HookMe creates playlists in **your** YouTube account through Google's official API. Google requires every app that does this to have its own "OAuth client", so you create one for yourself. It's free and needs no credit card.

Google sometimes renames these console pages. If a name below doesn't match, look for the closest equivalent.

## 1. Create a project
1. Go to <https://console.cloud.google.com/> and sign in with the Google account that owns your YouTube channel.
2. Use the project picker at the top → **New project** → name it `HookMe` → **Create**. Make sure it's selected afterwards.

## 2. Turn on the YouTube API
1. Menu → **APIs & Services → Library**.
2. Search **YouTube Data API v3** → open it → **Enable**.

## 3. Set up the consent screen
1. Menu → **APIs & Services → OAuth consent screen** (newer consoles call this **Google Auth Platform**). Click **Get started** if asked.
2. App name `HookMe`, user support email = yours. Audience: **External**. Contact email = yours. Accept and **Create**.
3. Under **Audience → Test users**, add your own Google address.

## 4. Create the client
1. **Clients** (or **Credentials → Create credentials → OAuth client ID**).
2. Application type: **Desktop app**. Name: `HookMe desktop`. **Create**.
3. Click **Download JSON**.

## 5. Give it to HookMe
Save the downloaded file as:

```
%LOCALAPPDATA%\HookMe\youtube-client.json
```

PowerShell one-liner (adjust the Downloads file name):

```powershell
Copy-Item "$env:USERPROFILE\Downloads\client_secret_*.json" "$env:LOCALAPPDATA\HookMe\youtube-client.json"
```

Then in HookMe open a playlist → **Create YouTube playlist** → **Connect YouTube**. Google will show an "unverified app" screen: that's your own app, so choose **Continue** (sometimes under **Advanced**).

## 6. Optional: stop the weekly re-login
While the app's publishing status is **Testing**, Google expires the sign-in after 7 days, and HookMe will ask you to connect again. To stop that, go to **Audience → Publish app → In production**. You don't need Google's verification for personal use. You'll keep seeing the "unverified app" warning when you connect, which is fine for an app only you use.

## Quota, in plain numbers
- Google gives each project 10,000 units per day, reset at midnight Pacific.
- Searching for one song costs 100. Adding it to a playlist costs 50. Creating the playlist costs 50.
- A new 30-song playlist costs about **4,550 units**, so roughly two fresh playlists a day. Songs HookMe has already matched cost only 50, so repeat artists get cheaper.
- HookMe shows the cost before it starts and refuses an export that wouldn't fit.

## How it chooses the video
For each song it searches YouTube's Music category and prefers, in order:
1. YouTube's auto-generated **"Artist - Topic"** channels (label-supplied official audio)
2. The artist's **VEVO** channel
3. The artist's own channel

It penalises covers, karaoke, live versions, remixes, sped-up/slowed edits and reaction videos, unless the song title itself says "live" or "remix". If nothing official turns up, it skips the song and lists it, instead of adding a fan upload.

YouTube playlists also show up in YouTube Music under **Library → Playlists**.
