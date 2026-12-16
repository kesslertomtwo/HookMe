# Lock screen / headset controls: during a solo run the page is a media session; ⏭ = Love, ⏮ = Not this one,
# ⏯ = Keep, with the sample as the "now playing" title. Off again after the run. Run: python3 tests/ui/media_session.py
import asyncio, functools, http.server, json, os, threading, sys
from playwright.async_api import async_playwright
ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
class Q(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a): pass
srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), functools.partial(Q, directory=ROOT))
threading.Thread(target=srv.serve_forever, daemon=True).start()
U = f"http://127.0.0.1:{srv.server_address[1]}/?demo&nosw"
HOOK = """window.__ms = {}; const real = navigator.mediaSession.setActionHandler.bind(navigator.mediaSession);
navigator.mediaSession.setActionHandler = (a, h) => { window.__ms[a] = h; return real(a, h); };"""
async def main():
    async with async_playwright() as p:
        b = await p.chromium.launch(args=["--autoplay-policy=no-user-gesture-required"])
        ctx = await b.new_context(viewport={"width": 1200, "height": 900}, accept_downloads=True)
        await ctx.add_init_script(HOOK)
        pg = await ctx.new_page(); errs = []
        pg.on("pageerror", lambda e: errs.append(str(e))); pg.on("console", lambda m: errs.append(m.text) if m.type == "error" else None)
        await pg.goto(U); await pg.wait_for_selector("#whoChips .whoChip[data-id]"); await pg.wait_for_timeout(1000)
        at = lambda n: pg.wait_for_function(f"() => document.querySelector('#count').textContent === '{n}'", timeout=15000)
        await pg.click("#startBtn"); await at(1)
        meta = await pg.evaluate("() => ({ title: navigator.mediaSession.metadata?.title, album: navigator.mediaSession.metadata?.album, state: navigator.mediaSession.playbackState })")
        title1 = await pg.inner_text("#reveal b")
        await pg.evaluate("() => window.__ms.nexttrack()"); await at(2)
        await pg.evaluate("() => window.__ms.previoustrack()"); await at(3)
        await pg.evaluate("() => window.__ms.pause()"); await at(4)
        await pg.click("#finishEarly")
        for _ in range(30):
            if not await pg.is_hidden("#playoff"): await pg.keyboard.press("ArrowLeft")
            if not await pg.is_hidden("#result"): break
            await pg.wait_for_timeout(400)
        after = await pg.evaluate("() => ({ next: window.__ms.nexttrack, state: navigator.mediaSession.playbackState, meta: navigator.mediaSession.metadata })")
        await pg.click('[data-go="history"]'); await pg.wait_for_timeout(800)
        async with pg.expect_download() as d: await pg.click('#history .diagBtn')
        ev = [json.loads(l) for l in open(await (await d.value).path()).read().splitlines()]
        votes = [e['vote'] for e in ev if e['e'] == 'vote'][:3]
        print("meta:", meta, "| reveal:", title1, "| votes:", votes, "| after:", after, "| errors:", errs)
        ok = meta['title'] == title1 and meta['state'] == 'playing' and votes == ['Love', 'NotThis', 'Keep'] and after['next'] is None and after['state'] == 'none' and not errs
        await b.close()
    sys.exit(0 if ok else 1)
asyncio.run(main())
