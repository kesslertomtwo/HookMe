# Match card: a duo run on one device, then "Match card" draws a 1080×1350 PNG (shown, and saved by the link).
# Run from the repo root: python3 tests/ui/match_card.py [out.png]
import asyncio, functools, http.server, os, struct, threading, sys
from playwright.async_api import async_playwright
ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
OUT = sys.argv[1] if len(sys.argv) > 1 else "/tmp/match-card.png"
class Q(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a): pass
srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), functools.partial(Q, directory=ROOT))
threading.Thread(target=srv.serve_forever, daemon=True).start()
U = f"http://127.0.0.1:{srv.server_address[1]}/?demo&nosw"
async def main():
    async with async_playwright() as p:
        b = await p.chromium.launch(args=["--autoplay-policy=no-user-gesture-required"])
        pg = await (await b.new_context(viewport={"width": 1200, "height": 900}, accept_downloads=True)).new_page(); errs = []
        pg.on("pageerror", lambda e: errs.append(str(e))); pg.on("console", lambda m: errs.append(m.text) if m.type == "error" else None)
        await pg.goto(U); await pg.wait_for_selector("#whoChips .whoChip[data-id]"); await pg.wait_for_timeout(1000)
        hidden_solo = True
        await pg.click("#whoNew"); await pg.fill("#whoName", "Maya"); await pg.click("#whoAdd button:not(.link)"); await pg.wait_for_timeout(500)
        await pg.click("#whoChips .whoChip[data-id]:not([aria-pressed=true])")   # back to the first person
        await pg.wait_for_timeout(300)
        if not await pg.is_visible('[data-mode="duo"]'): await pg.click("summary:has-text(\"Who's listening\")")
        await pg.click('[data-mode="duo"]'); await pg.wait_for_timeout(200)
        await pg.select_option("#p2", label="Maya")
        await pg.click("#startBtn"); await pg.wait_for_function("() => document.querySelector('#count').textContent === '1'", timeout=15000)
        for i in range(8):
            await pg.keyboard.press("ArrowUp" if i % 3 else "ArrowLeft"); await pg.keyboard.press("w" if i % 2 else "a")
            await pg.wait_for_timeout(600)
        await pg.click("#finishEarly")
        for _ in range(30):
            if not await pg.is_hidden("#playoff"): await pg.keyboard.press("ArrowLeft")
            if not await pg.is_hidden("#result"): break
            await pg.wait_for_timeout(400)
        await pg.wait_for_selector("#result:not([hidden])", timeout=30000)
        title = await pg.inner_text("#resultTitle")
        await pg.click("#cardBtn"); await pg.wait_for_selector(".cardImg", timeout=10000)
        async with pg.expect_download() as d: await pg.click("#cardSave")
        path = await (await d.value).path(); data = open(path, "rb").read(); open(OUT, "wb").write(data)
        w, h = struct.unpack(">II", data[16:24])
        await pg.click('[data-go="setup"]'); await pg.wait_for_timeout(300)
        print("title:", title, "| png:", w, "x", h, len(data), "bytes | saved as", (await d.value).suggested_filename, "| errors:", errs)
        ok = data[:8] == b"\x89PNG\r\n\x1a\n" and (w, h) == (1080, 1350) and "Maya" in title and not errs
        await b.close()
    sys.exit(0 if ok else 1)
asyncio.run(main())
