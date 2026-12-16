# Headless smoke run of the web app on the demo catalog, phone-sized, served as static files (like GitHub Pages).
# Run from the repo root:  python3 tests/ui/smoke_web.py   (needs: pip install playwright; playwright install chromium)
import asyncio, json, functools, http.server, os, sys, threading
from playwright.async_api import async_playwright

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
OUT = sys.argv[1] if len(sys.argv) > 1 else "/tmp"

class Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a): pass

def serve():
    h = functools.partial(Quiet, directory=ROOT)
    s = http.server.ThreadingHTTPServer(("127.0.0.1", 0), h)
    threading.Thread(target=s.serve_forever, daemon=True).start()
    return s

async def run_once(pg, base, shots):
    await pg.goto(base + "/hookme/?demo"); await pg.wait_for_selector("#genres .chip", state="attached", timeout=15000)
    if shots: await pg.screenshot(path=f"{OUT}/web-1-setup.png", full_page=True)
    if not await pg.is_visible('#s-budgetMinutes'): await pg.click("summary:has-text('Time and length')")
    await pg.fill('#s-budgetMinutes', '1'); await pg.dispatch_event('#s-budgetMinutes', 'input')
    if not await pg.is_visible('.chip[data-g="464"]'): await pg.click("summary:has-text('Genres')")
    await pg.click('.chip[data-g="464"]'); await pg.click('.chip[data-g="464"]')   # Metal -> never
    await pg.click('[data-m="HighBright"]')
    await pg.wait_for_timeout(500)
    await pg.click('#startBtn')
    await pg.wait_for_selector('#play:not([hidden])', timeout=10000)
    await pg.wait_for_timeout(2500)
    if shots: await pg.screenshot(path=f"{OUT}/web-2-play.png")
    keys = ["ArrowUp", "ArrowRight", "ArrowLeft", "h", "ArrowDown", "ArrowUp", "ArrowRight"]
    i = 0
    while not await pg.is_hidden('#play') and i < 60:
        await pg.keyboard.press(keys[i % len(keys)]); await pg.wait_for_timeout(700); i += 1
    for _ in range(10):
        if not await pg.is_hidden('#playoff'):
            if shots: await pg.screenshot(path=f"{OUT}/web-3-playoff.png")
            await pg.keyboard.press("ArrowLeft")
        await pg.wait_for_timeout(900)
    await pg.wait_for_selector('#result:not([hidden])', timeout=30000)
    if shots: await pg.screenshot(path=f"{OUT}/web-4-result.png", full_page=True)
    n = await pg.locator('#tracks li').count()
    return i, n

async def main():
    srv = serve()
    # Pages serves the repo under /hookme/: mimic that so relative paths are exercised.
    base = f"http://127.0.0.1:{srv.server_address[1]}"
    os.makedirs(f"{ROOT}/.smoke", exist_ok=True)
    if not os.path.islink(f"{ROOT}/.smoke/hookme"): os.symlink(ROOT, f"{ROOT}/.smoke/hookme")
    srv.RequestHandlerClass.keywords["directory"] = f"{ROOT}/.smoke"
    async with async_playwright() as p:
        b = await p.chromium.launch(args=["--autoplay-policy=no-user-gesture-required"])
        ctx = await b.new_context(viewport={"width": 412, "height": 915}, device_scale_factor=2, is_mobile=True, has_touch=True)
        pg = await ctx.new_page()
        errs = []
        pg.on("console", lambda m: errs.append(m.text) if m.type == "error" else None)
        pg.on("pageerror", lambda e: errs.append(str(e)))
        pg.on("response", lambda r: errs.append(f"{r.status} {r.url}") if r.status >= 400 else None)
        votes, tracks = await run_once(pg, base, True)
        print("run 1: votes", votes, "playlist", tracks)
        async with pg.expect_download() as d: await pg.click('#amazonBtn')
        csv = await (await d.value).path()
        print("csv lines:", len(open(csv, encoding='utf-8-sig').read().strip().splitlines()))
        await pg.click('#ytBtn'); print("yt note:", (await pg.inner_text('#exportMsg'))[:80])
        await pg.click('.chip:has-text("Bangers")'); await pg.click('#fbSave'); await pg.wait_for_timeout(300)
        print("feedback:", await pg.inner_text('#fbMsg'))
        # Reload: history must survive (IndexedDB), and a second run starts from the cache.
        votes2, tracks2 = await run_once(pg, base, False)
        print("run 2: votes", votes2, "playlist", tracks2)
        await pg.click('[data-go="history"]'); await pg.wait_for_timeout(800)
        print("history rows:", await pg.locator('#runs li').count())
        async with pg.expect_download() as d: await pg.click('#history .diagBtn')
        trace = open(await (await d.value).path()).read().splitlines()
        ev = [json.loads(l) for l in trace]
        print("trace events:", len(ev), sorted({e['e'] for e in ev}))
        print("client events:", [(e.get('kind'), e.get('ms')) for e in ev if e['e'] == 'client'])
        print("errors:", errs)
        await b.close()
    srv.shutdown()
    os.remove(f"{ROOT}/.smoke/hookme"); os.rmdir(f"{ROOT}/.smoke")
    sys.exit(1 if errs or tracks < 10 else 0)

asyncio.run(main())
