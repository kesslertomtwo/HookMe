# Undo: vote, undo (button and Z key), the previous sample plays again and the count steps back; the run ends with the
# re-votes only. Run from the repo root: python3 tests/ui/undo.py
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
        pg = await (await b.new_context(viewport={"width": 1200, "height": 900})).new_page(); errs = []
        pg.on("pageerror", lambda e: errs.append(str(e))); pg.on("console", lambda m: errs.append(m.text) if m.type == "error" else None)
        await pg.goto(U); await pg.wait_for_selector("#whoChips .whoChip[data-id]"); await pg.wait_for_timeout(1200)
        count = lambda: pg.inner_text("#count")
        title = lambda: pg.inner_text("#reveal b")
        await pg.click("#startBtn"); await pg.wait_for_function("() => document.querySelector('#count').textContent === '1'", timeout=15000)
        hidden0 = await pg.is_hidden("#undoBtn")
        t1 = await title(); await pg.keyboard.press("ArrowUp")
        await pg.wait_for_function("() => document.querySelector('#count').textContent === '2'", timeout=15000)
        t2 = await title()
        await pg.click("#undoBtn")          # while sample 2 plays: back to sample 1
        await pg.wait_for_function("() => document.querySelector('#count').textContent === '1'", timeout=15000)
        again1 = await title()
        await pg.keyboard.press("ArrowLeft")  # re-judge sample 1 as "not this one"
        await pg.wait_for_function("() => document.querySelector('#count').textContent === '2'", timeout=15000)
        again2 = await title()
        await pg.keyboard.press("ArrowRight"); await pg.wait_for_function("() => document.querySelector('#count').textContent === '3'", timeout=15000)
        await pg.keyboard.press("z")          # Z: back to sample 2
        await pg.wait_for_function("() => document.querySelector('#count').textContent === '2'", timeout=15000)
        again2b = await title()
        await pg.keyboard.press("ArrowUp"); await pg.wait_for_function("() => document.querySelector('#count').textContent === '3'", timeout=15000)
        await pg.click("#finishEarly")
        for _ in range(30):
            if not await pg.is_hidden("#playoff"): await pg.keyboard.press("ArrowLeft")
            if not await pg.is_hidden("#result"): break
            await pg.wait_for_timeout(400)
        meta = await pg.inner_text("#resultTitle")
        print("undo hidden at start:", hidden0, "| s1:", t1, "→", again1, "| s2:", t2, "→", again2, again2b, "| result:", meta, "| errors:", errs)
        ok = hidden0 and t1 == again1 and t2 == again2 == again2b and "from 3 gut calls" in meta   # sample 1, sample 2 (re-judged), sample 3 skipped by Finish and not errs
        await b.close()
    sys.exit(0 if ok else 1)
asyncio.run(main())
