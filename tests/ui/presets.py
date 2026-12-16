# Decades + presets: pick a mood and the 80s, save as "Car"; change both; tapping "Car" brings them back; survives a
# reload; delete removes it. Run from the repo root: python3 tests/ui/presets.py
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
        pg = await (await b.new_context(viewport={"width": 390, "height": 844}, is_mobile=True, has_touch=True)).new_page(); errs = []
        pg.on("pageerror", lambda e: errs.append(str(e))); pg.on("console", lambda m: errs.append(m.text) if m.type == "error" else None)
        await pg.goto(U); await pg.wait_for_selector("#whoChips .whoChip[data-id]")
        state = lambda: pg.evaluate("() => [document.querySelector('.mood[aria-pressed=true]').dataset.m, [...document.querySelectorAll('#decades .chip[aria-pressed=true]')].map(c => c.textContent).join(',')]")
        await pg.click('.mood[data-m="HighBright"]')
        await pg.click("details.fold:has(#decades) summary"); await pg.click('#decades .chip[data-d="1980"]')
        await pg.click("#presetNew"); await pg.fill("#presetName", "Car"); await pg.click("#presetAdd button:has-text('Save')")
        active = await pg.get_attribute("#presetChips .chip", "aria-pressed")
        await pg.click('.mood[data-m="LowBright"]'); await pg.click('#decades .chip[data-d="1980"]')
        changed = await state(); inactive = await pg.get_attribute("#presetChips .chip", "aria-pressed")
        await pg.click("#presetChips .chip:has-text('Car')"); back = await state()
        await pg.wait_for_timeout(900); await pg.reload(); await pg.wait_for_selector("#presetChips .chip")
        after = await pg.inner_text("#presetChips .chip")
        await pg.screenshot(path="/tmp/presets.png")
        await pg.click("#presetChips .x"); await pg.wait_for_timeout(900); await pg.reload(); await pg.wait_for_selector("#whoChips .whoChip[data-id]")
        left = await pg.eval_on_selector_all("#presetChips .chip", "c => c.length")
        print("active:", active, "| changed:", changed, inactive, "| back:", back, "| after reload:", after, "| after delete:", left, "| errors:", errs)
        ok = active == "true" and changed == ["LowBright", ""] and inactive == "false" and back == ["HighBright", "80s"] and after == "Car" and left == 0 and not errs
        await b.close()
    sys.exit(0 if ok else 1)
asyncio.run(main())
