# Rooms: three browsers (host + two friends, each with its own storage) through the local relay (relay/dev-server.mjs).
# Host makes a room, friends join by link, everyone votes on their own page, the playlist reaches everyone, each
# phone keeps the run, and a second round can start. Run from the repo root (needs `npm install` in relay/):
#   python3 tests/ui/room.py
import asyncio, functools, http.server, os, re, subprocess, threading, sys, time
from playwright.async_api import async_playwright
ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
class Q(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a): pass
srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), functools.partial(Q, directory=ROOT))
threading.Thread(target=srv.serve_forever, daemon=True).start()
relay = subprocess.Popen(["node", os.path.join(ROOT, "relay", "dev-server.mjs"), "0"], stdout=subprocess.PIPE, text=True)
port = re.search(r":(\d+)", relay.stdout.readline()).group(1)
BASE = f"http://127.0.0.1:{srv.server_address[1]}/?demo&nosw&relay=http://127.0.0.1:{port}"

async def person(b, name, errs):
    ctx = await b.new_context(viewport={"width": 390, "height": 844}, is_mobile=True, has_touch=True)
    pg = await ctx.new_page()
    pg.on("pageerror", lambda e: errs.append(f"{name}: {e}")); pg.on("console", lambda m: errs.append(f"{name}: {m.text}") if m.type == "error" else None)
    await pg.goto(BASE); await pg.wait_for_selector("#whoChips .whoChip[data-id]"); await pg.wait_for_timeout(800)
    if name != "Me":
        await pg.click("#whoNew"); await pg.fill("#whoName", name); await pg.click("#whoAdd button:not(.link)"); await pg.wait_for_timeout(400)
    return pg

async def keep_voting(pg, key, stop):
    while not stop.is_set():
        try:
            if await pg.is_visible("#play"): await pg.keyboard.press(key)
        except Exception: pass
        await asyncio.sleep(0.4)

async def main():
    errs = []
    async with async_playwright() as p:
        b = await p.chromium.launch(args=["--autoplay-policy=no-user-gesture-required"])
        host, maya, sam = await person(b, "Me", errs), await person(b, "Maya", errs), await person(b, "Sam", errs)
        await host.click("#roomOpen"); await host.click("#roomCreate")
        await host.wait_for_function("() => /^[A-Z0-9]{6}$/.test(document.querySelector('#roomTitle').textContent)")
        code = await host.inner_text("#roomTitle")
        for pg in (maya, sam):
            await pg.goto(BASE + "#room=" + code); await pg.wait_for_selector("#room:not([hidden])")
            await pg.click("#roomJoinForm button")
        await host.wait_for_function("() => /3 people/.test(document.querySelector('#roomGo').textContent) && !document.querySelector('#roomGo').disabled", timeout=20000)
        lobby = await host.inner_text("#roomMembers")
        await host.screenshot(path="/tmp/room-lobby.png")
        await host.click("#roomGo")
        for pg in (host, maya, sam): await pg.wait_for_selector("#play:not([hidden])", timeout=20000)
        stop = asyncio.Event()
        voters = [asyncio.create_task(keep_voting(pg, k, stop)) for pg, k in ((host, "ArrowUp"), (maya, "ArrowRight"), (sam, "ArrowLeft"))]
        await host.wait_for_function("() => +document.querySelector('#count').textContent >= 5", timeout=60000)
        await maya.screenshot(path="/tmp/room-member-play.png")
        tally = await maya.inner_text("#matchLine")
        stop.set(); await asyncio.gather(*voters)
        await host.click("#finishEarly")
        for pg in (host, maya, sam): await pg.wait_for_selector("#result:not([hidden])", timeout=30000)
        titles = [await pg.inner_text("#resultTitle") for pg in (host, maya, sam)]
        songs = [await pg.locator("#tracks li").count() for pg in (host, maya, sam)]
        await sam.screenshot(path="/tmp/room-member-result.png")
        # Each phone keeps the run in its own history.
        hist = []
        for pg in (maya, sam):
            await pg.click('[data-go="history"]'); await pg.wait_for_timeout(600); hist.append(await pg.locator("#runs li button").count())
        # Second round: members resend their (updated) taste; the host can start again.
        await host.click("#roomBack")
        await host.wait_for_function("() => /3 people/.test(document.querySelector('#roomGo').textContent) && !document.querySelector('#roomGo').disabled", timeout=20000)
        again = True
        print("lobby:", lobby.replace("\n", " | "), "| tally on a member:", tally, "| titles:", titles, "| songs:", songs, "| member histories:", hist, "| round 2 ready:", again, "| errors:", errs)
        ok = (all(t == "Our playlist: Me, Maya & Sam" for t in titles) and songs == [30, 30, 30] and hist == [1, 1] and "liked it" in tally and not errs)
        await b.close()
    relay.terminate(); srv.shutdown()
    sys.exit(0 if ok else 1)
asyncio.run(main())
