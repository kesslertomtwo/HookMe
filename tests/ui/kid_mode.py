# Kid mode: add a kid from the setup screen, run with two big buttons (keys and swipes can't veto a genre),
# no playoff, straight to a short playlist. Run from the repo root: python3 tests/ui/kid_mode.py
import asyncio, functools, http.server, os, threading, sys
from playwright.async_api import async_playwright
ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
class Q(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a): pass
srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), functools.partial(Q, directory=ROOT))
threading.Thread(target=srv.serve_forever, daemon=True).start()
U = f"http://127.0.0.1:{srv.server_address[1]}/?demo&nosw"
async def main():
    async with async_playwright() as p:
        b = await p.chromium.launch(args=["--autoplay-policy=no-user-gesture-required"])
        ctx = await b.new_context(viewport={"width": 390, "height": 844}, device_scale_factor=2, is_mobile=True, has_touch=True)
        pg = await ctx.new_page(); errs = []
        pg.on("pageerror", lambda e: errs.append(str(e))); pg.on("console", lambda m: errs.append(m.text) if m.type == "error" else None)
        await pg.goto(U); await pg.wait_for_selector("#whoChips .whoChip[data-id]")
        await pg.click("#whoNew"); await pg.fill("#whoName", "Lulu"); await pg.check("#whoKid"); await pg.click("#whoAdd button:has-text('Add')")
        await pg.wait_for_selector(".whoChip.kid[aria-pressed=true]:has-text('Lulu')")
        st = await pg.evaluate("() => ({ kid: document.querySelector('#kid').checked, clean: document.querySelector('#cleanOnly').checked, cleanLocked: document.querySelector('#cleanOnly').disabled, body: document.body.classList.contains('kid') })")
        await pg.screenshot(path="/tmp/kid-setup.png")
        await pg.wait_for_timeout(1200)
        await pg.click("#startBtn"); await pg.wait_for_function("() => document.querySelector('#count').textContent === '1'", timeout=15000)
        buttons = await pg.eval_on_selector_all("#voteRows button", "bs => bs.map(b => b.dataset.v)")
        await pg.screenshot(path="/tmp/kid-play.png")
        await pg.tap(".kidYes"); await pg.wait_for_function("() => document.querySelector('#count').textContent === '2'", timeout=15000)
        await pg.keyboard.press("ArrowDown")   # would be "not this genre" for a grown-up
        await pg.wait_for_function("() => document.querySelector('#count').textContent === '3'", timeout=15000)
        await pg.tap(".kidNo"); await pg.wait_for_timeout(700)
        await pg.click("#finishEarly")
        saw_playoff = False
        for _ in range(20):
            if not await pg.is_hidden("#playoff"): saw_playoff = True
            if not await pg.is_hidden("#result"): break
            await pg.wait_for_timeout(300)
        n = await pg.eval_on_selector_all("#tracks li", "l => l.length")
        await pg.screenshot(path="/tmp/kid-result.png")
        print("setup:", st, "| buttons:", buttons, "| playoff:", saw_playoff, "| playlist:", n, "| errors:", errs)
        ok = st == {"kid": True, "clean": True, "cleanLocked": True, "body": True} and buttons == ["Love", "NotThis"] and not saw_playoff and 0 < n <= 20 and not errs
        await b.close()
    sys.exit(0 if ok else 1)
asyncio.run(main())
