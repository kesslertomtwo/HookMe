# Share link: make a playlist, Share link copies a URL; a fresh browser opening it sees the list, and "Find my own
# version" starts their next run near those artists. Run from the repo root: python3 tests/ui/share.py
import asyncio, functools, http.server, os, threading, sys
from playwright.async_api import async_playwright
ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
class Q(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a): pass
srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), functools.partial(Q, directory=ROOT))
threading.Thread(target=srv.serve_forever, daemon=True).start()
ORIGIN = f"http://127.0.0.1:{srv.server_address[1]}"
async def main():
    async with async_playwright() as p:
        b = await p.chromium.launch(args=["--autoplay-policy=no-user-gesture-required"]); errs = []
        ctx = await b.new_context(viewport={"width": 1200, "height": 900}, permissions=["clipboard-read", "clipboard-write"])
        pg = await ctx.new_page()
        pg.on("pageerror", lambda e: errs.append(str(e))); pg.on("console", lambda m: errs.append(m.text) if m.type == "error" else None)
        await pg.goto(ORIGIN + "/?demo&nosw"); await pg.wait_for_selector("#whoChips .whoChip[data-id]"); await pg.wait_for_timeout(1200)
        await pg.click("#startBtn"); await pg.wait_for_function("() => document.querySelector('#count').textContent === '1'", timeout=15000)
        for k in ["ArrowUp", "ArrowUp", "ArrowRight", "ArrowUp"]: await pg.keyboard.press(k); await pg.wait_for_timeout(500)
        await pg.click("#finishEarly")
        for _ in range(30):
            if not await pg.is_hidden("#playoff"): await pg.keyboard.press("ArrowLeft")
            if not await pg.is_hidden("#result"): break
            await pg.wait_for_timeout(400)
        n = await pg.eval_on_selector_all("#tracks li", "l => l.length")
        # web 2.8: hear a playlist song; a second tap stops it; another song takes over.
        await pg.click("#tracks .pv >> nth=0"); await pg.wait_for_function("() => document.querySelectorAll('#tracks .pv')[0].textContent === 'Stop'", timeout=10000)
        await pg.click("#tracks .pv >> nth=1"); await pg.wait_for_function("() => document.querySelectorAll('#tracks .pv')[1].textContent === 'Stop'", timeout=10000)
        first_back = await pg.inner_text("#tracks .pv >> nth=0")
        await pg.click("#tracks .pv >> nth=1"); stopped = await pg.inner_text("#tracks .pv >> nth=1")
        await pg.click("#moreBtn"); await pg.wait_for_function("() => document.querySelectorAll('#tracks li').length === 40", timeout=10000)
        more_msg = await pg.inner_text("#exportMsg"); n = 40
        await pg.click("#shareBtn"); await pg.wait_for_function("() => /Link copied|Copy this link/.test(document.querySelector(\"#exportMsg\").textContent)")
        msg = await pg.inner_text("#exportMsg")
        url = await pg.evaluate("navigator.clipboard.readText()")
        # Someone else, fresh browser.
        ctx2 = await b.new_context(viewport={"width": 390, "height": 844}, is_mobile=True, has_touch=True)
        pg2 = await ctx2.new_page()
        pg2.on("pageerror", lambda e: errs.append(str(e))); pg2.on("console", lambda m: errs.append(m.text) if m.type == "error" else None)
        await pg2.goto(url.replace("/?demo&nosw", "/?demo&nosw") if "?" in url else url.replace("/#", "/?demo&nosw#"))
        await pg2.wait_for_selector("#shared:not([hidden])", timeout=15000)
        n2 = await pg2.eval_on_selector_all("#sharedTracks li", "l => l.length")
        who = await pg2.inner_text("#sharedFrom"); stitle = await pg2.inner_text("#sharedTitle")
        await pg2.screenshot(path="/tmp/share-open.png")
        await pg2.click("#sharedStart"); await pg2.wait_for_selector("#setup:not([hidden])")
        seeds = await pg2.eval_on_selector_all("#seedChips .seed", "c => c.length")
        hash_after = await pg2.evaluate("location.hash")
        await pg2.goto(ORIGIN + "/?demo&nosw#p=zgarbage"); await pg2.wait_for_selector("#setupMsg:not([hidden])")
        bad = await pg2.inner_text("#setupMsg")
        print("preview:", first_back, stopped, "| playlist:", n, "| msg:", msg[:40], "| url len:", len(url), "| shared:", n2, who, "| seeds:", seeds, "| title:", stitle, "| hash after:", repr(hash_after), "| bad:", bad[:40], "| errors:", errs)
        ok = n > 0 and n2 == n and url.startswith(ORIGIN) and "#p=z" in url and 0 < seeds <= 5 and hash_after == "" and more_msg.startswith("Added 10") and first_back == "Play" and stopped == "Play" and "damaged" in bad and stitle == "A HookMe mix" and who == "A shared playlist" and not errs
        await b.close()
    sys.exit(0 if ok else 1)
asyncio.run(main())
