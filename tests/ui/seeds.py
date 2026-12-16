# Quick start: a new listener sees the nudge, searches an artist, picks it; the chip survives a reload and the nudge goes.
# Run from the repo root: python3 tests/ui/seeds.py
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
        b = await p.chromium.launch()
        ctx = await b.new_context(viewport={"width": 390, "height": 844}, device_scale_factor=2, is_mobile=True, has_touch=True)
        pg = await ctx.new_page(); errs = []
        pg.on("pageerror", lambda e: errs.append(str(e))); pg.on("console", lambda m: errs.append(m.text) if m.type == "error" else None)
        await pg.goto(U); await pg.wait_for_selector("#whoChips .whoChip[data-id]")
        nudge = await pg.is_visible("#seedNudge")
        await pg.click("#seedOpen"); await pg.wait_for_timeout(400)
        await pg.fill("#seedQ", "jazz act"); await pg.wait_for_selector("#seedHits button", timeout=5000)
        await pg.screenshot(path="/tmp/seed-search.png")
        await pg.click("#seedHits li:first-child button"); await pg.wait_for_selector("#seedChips .seed")
        await pg.fill("#seedQ", "rock act b"); await pg.wait_for_selector("#seedHits button"); await pg.keyboard.press("Enter")
        await pg.wait_for_function("() => document.querySelectorAll('#seedChips .seed').length === 2")
        await pg.wait_for_timeout(900)   # saved after 400 ms
        await pg.reload(); await pg.wait_for_selector("#whoChips .whoChip[data-id]")
        chips = await pg.eval_on_selector_all("#seedChips .seed", "c => c.map(x => x.textContent.replace('×', '').trim())")
        nudge_after = await pg.is_visible("#seedNudge")
        await pg.click("#seedFold summary"); await pg.click("#seedChips .seed >> nth=0"); await pg.wait_for_timeout(700)
        await pg.reload(); await pg.wait_for_selector("#whoChips .whoChip[data-id]")
        left = await pg.eval_on_selector_all("#seedChips .seed", "c => c.length")
        print("nudge:", nudge, "| chips:", chips, "| nudge after:", nudge_after, "| after remove:", left, "| errors:", errs)
        ok = nudge and chips == ["Jazz Act A", "Rock Act B"] and not nudge_after and left == 1 and not errs
        await b.close()
    sys.exit(0 if ok else 1)
asyncio.run(main())
