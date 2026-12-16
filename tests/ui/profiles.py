# Profiles: add a person from the setup screen, switch with one tap, the listener survives a reload, and a run's
# votes train the chosen person's taste only. Run from the repo root: python3 tests/ui/profiles.py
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
        await pg.click("#whoNew"); await pg.fill("#whoName", "Maya"); await pg.click("#whoAdd button:has-text('Add')")
        await pg.wait_for_selector(".whoChip[aria-pressed=true]:has-text('Maya')")
        await pg.screenshot(path="/tmp/m-who.png")
        await pg.reload(); await pg.wait_for_selector("#whoChips .whoChip[data-id]")
        remembered = await pg.inner_text(".whoChip[aria-pressed=true]")
        await pg.wait_for_timeout(1500)
        await pg.click("#startBtn"); await pg.wait_for_function("() => document.querySelector('#count').textContent === '1'", timeout=15000)
        for k in ["ArrowUp", "ArrowUp", "ArrowRight"]: await pg.keyboard.press(k); await pg.wait_for_timeout(600)
        await pg.click("#finishEarly")
        for _ in range(20):
            if not await pg.is_hidden("#playoff"): await pg.keyboard.press("ArrowLeft")
            if not await pg.is_hidden("#result"): break
            await pg.wait_for_timeout(500)
        await pg.click('[data-go="setup"]')
        await pg.click(".whoChip:has-text('Me')"); await pg.wait_for_timeout(300)
        await pg.click('[data-go="taste"]'); await pg.wait_for_timeout(500)
        me_meta = await pg.inner_text("#tasteMeta")
        await pg.click('[data-go="setup"]'); await pg.click(".whoChip:has-text('Maya')"); await pg.click('[data-go="taste"]'); await pg.wait_for_timeout(500)
        maya_meta = await pg.inner_text("#tasteMeta"); title = await pg.inner_text("#tasteTitle")
        print("remembered:", remembered, "| Me:", me_meta, "| Maya:", maya_meta, "|", title, "| errors:", errs)
        ok = remembered == "Maya" and me_meta.startswith("Nothing yet") and "gut calls" in maya_meta and not errs
        await b.close()
    sys.exit(0 if ok else 1)
asyncio.run(main())
