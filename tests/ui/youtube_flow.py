# YouTube export through the real UI, with Google's sign-in script and the YouTube API faked at the network level.
# Run from the repo root: python3 tests/ui/youtube_flow.py
import asyncio, functools, http.server, json, os, threading, sys
from urllib.parse import urlparse, parse_qs
from playwright.async_api import async_playwright
ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
class Q(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a): pass
srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), functools.partial(Q, directory=ROOT))
threading.Thread(target=srv.serve_forever, daemon=True).start()
FAKE_GIS = """window.google = { accounts: { oauth2: { initTokenClient: cfg => ({ requestAccessToken: () => {
  window.__gisClient = cfg.client_id; window.__gisScope = cfg.scope;
  setTimeout(() => cfg.callback({ access_token: 'tok', expires_in: 3600 }), 50); } }) } } };"""
async def main():
    calls = []
    async def api(route):
        req = route.request; u = urlparse(req.url); calls.append((req.method, u.path, req.headers.get("authorization")))
        cors = {"Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization,content-type", "Access-Control-Allow-Methods": "GET,POST"}
        if req.method == "OPTIONS": return await route.fulfill(status=204, headers=cors)
        if u.path.endswith("/playlists"): body = {"id": "PLfake"}
        elif u.path.endswith("/search"):
            q = parse_qs(u.query)["q"][0]; body = {"items": [{"id": {"videoId": "v1"}, "snippet": {"title": q, "channelTitle": q + " - Topic"}}]}
        else: body = {"id": "item"}
        await route.fulfill(status=200, headers=cors, content_type="application/json", body=json.dumps(body))
    async with async_playwright() as p:
        b = await p.chromium.launch(args=["--autoplay-policy=no-user-gesture-required"])
        ctx = await b.new_context(viewport={"width": 390, "height": 844}, device_scale_factor=2, is_mobile=True, has_touch=True)
        await ctx.route("https://accounts.google.com/gsi/client", lambda r: r.fulfill(status=200, content_type="text/javascript", body=FAKE_GIS))
        await ctx.route("https://www.googleapis.com/**", api)
        pg = await ctx.new_page(); errs = []
        pg.on("pageerror", lambda e: errs.append(str(e))); pg.on("console", lambda m: errs.append(m.text) if m.type == "error" else None)
        await pg.goto(f"http://127.0.0.1:{srv.server_address[1]}/?demo&nosw"); await pg.wait_for_selector("#genres .chip", state="attached")
        await pg.click("summary:has-text('YouTube')")
        await pg.fill("#ytClientId", "nonsense"); await pg.click("#ytClientForm button"); await pg.wait_for_timeout(200)
        bad = await pg.inner_text("#ytClientMsg")
        await pg.fill("#ytClientId", "12345-abc.apps.googleusercontent.com"); await pg.click("#ytClientForm button"); await pg.wait_for_timeout(300)
        saved = await pg.inner_text("#ytClientMsg")
        await pg.click("#startBtn"); await pg.wait_for_function("() => document.querySelector('#count').textContent === '1'", timeout=15000)
        for k in ["ArrowUp", "ArrowRight", "ArrowUp", "h"]: await pg.keyboard.press(k); await pg.wait_for_timeout(700)
        await pg.click("#finishEarly")
        for _ in range(20):
            if not await pg.is_hidden("#playoff"): await pg.keyboard.press("ArrowLeft")
            if not await pg.is_hidden("#result"): break
            await pg.wait_for_timeout(500)
        await pg.wait_for_selector("#result:not([hidden])", timeout=30000)
        await pg.wait_for_function("() => !!window.google", timeout=5000)      # preloaded on the results screen
        # web 3.0: play without saving. Nothing matched yet, so "Play on YouTube" looks the songs up first (searches only).
        play_hidden0 = await pg.is_hidden("#ytPlay")
        await pg.click("#ytFind"); await pg.wait_for_selector("#ytPlay:not([hidden])", timeout=30000)
        play_href = await pg.get_attribute("#ytPlay", "href"); play_text = await pg.inner_text("#ytPlay")
        posts_after_find = [c for c in calls if c[0] == "POST"]
        await pg.click("#ytBtn"); await pg.wait_for_selector("#ytForm", timeout=5000)
        await pg.screenshot(path="/tmp/m-yt-form.png")
        await pg.fill("#ytTitle", "Test mix"); await pg.click("#ytForm button")
        await pg.wait_for_function("() => /Added \\d+ songs/.test(document.querySelector('#exportMsg').textContent)", timeout=30000)
        msg = await pg.inner_text("#exportMsg")
        await pg.screenshot(path="/tmp/m-yt-done.png")
        client = await pg.evaluate("window.__gisClient")
        # web 3.0: auto-export. Turn it on, run again: the playlist goes to YouTube without a tap (still signed in).
        await pg.click('[data-go="setup"]'); await pg.wait_for_timeout(500)
        if not await pg.is_visible("#ytAuto"): await pg.click("summary:has-text('YouTube')")
        await pg.check("#ytAuto"); await pg.wait_for_timeout(300)
        creates0 = len([c for c in calls if c[0] == "POST" and c[1].endswith("/playlists")])
        await pg.click("#startBtn"); await pg.wait_for_function("() => document.querySelector('#count').textContent === '1'", timeout=15000)
        for k in ["ArrowUp", "ArrowRight", "ArrowUp"]: await pg.keyboard.press(k); await pg.wait_for_timeout(700)
        await pg.click("#finishEarly")
        for _ in range(20):
            if not await pg.is_hidden("#playoff"): await pg.keyboard.press("ArrowLeft")
            if not await pg.is_hidden("#result"): break
            await pg.wait_for_timeout(500)
        await pg.wait_for_function("() => /Added \\d+ songs/.test(document.querySelector('#exportMsg').textContent)", timeout=30000)
        creates1 = len([c for c in calls if c[0] == "POST" and c[1].endswith("/playlists")])
        print("play link before:", not play_hidden0, "| after find:", play_text, play_href[:60], "| POSTs during find:", len(posts_after_find), "| auto created:", creates1 - creates0)
        print("bad id:", bad[:60]); print("saved:", saved); print("gis client:", client); print("result:", msg.splitlines()[0])
        print("api calls:", len(calls), "| all with token:", all(a == "Bearer tok" for m, _, a in calls if m != "OPTIONS"), "| errors:", errs)
        ok = ("Added 0 " not in msg and "Added" in msg and client == "12345-abc.apps.googleusercontent.com" and not errs
              and play_hidden0 and play_href.startswith("https://www.youtube.com/watch_videos?video_ids=") and not posts_after_find and creates1 - creates0 == 1)
        await b.close()
    sys.exit(0 if ok else 1)
asyncio.run(main())
