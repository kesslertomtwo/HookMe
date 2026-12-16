# "More like this": M during a sample counts as Love, the queued samples go back, and the next picks lean towards it
# (pick mode "Like" in the trace). The button shows for one listener. Run from the repo root: python3 tests/ui/more_like.py
import asyncio, functools, http.server, json, os, threading, sys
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
        pg = await (await b.new_context(viewport={"width": 1200, "height": 900}, accept_downloads=True)).new_page(); errs = []
        pg.on("pageerror", lambda e: errs.append(str(e))); pg.on("console", lambda m: errs.append(m.text) if m.type == "error" else None)
        await pg.goto(U); await pg.wait_for_selector("#whoChips .whoChip[data-id]"); await pg.wait_for_timeout(1200)
        at = lambda n: pg.wait_for_function(f"() => document.querySelector('#count').textContent === '{n}'", timeout=15000)
        await pg.click("#startBtn"); await at(1)
        visible = await pg.is_visible("#likeBtn")
        await pg.keyboard.press("ArrowLeft"); await at(2)
        await pg.keyboard.press("m"); await at(3)
        hint = await pg.inner_text("#playHint")
        for n in range(3, 9):
            await pg.keyboard.press("ArrowRight"); await at(n + 1)
        await pg.click("#finishEarly")
        for _ in range(30):
            if not await pg.is_hidden("#playoff"): await pg.keyboard.press("ArrowLeft")
            if not await pg.is_hidden("#result"): break
            await pg.wait_for_timeout(400)
        await pg.click('[data-go="history"]'); await pg.wait_for_timeout(800)
        async with pg.expect_download() as d: await pg.click('#history .diagBtn')
        ev = [json.loads(l) for l in open(await (await d.value).path()).read().splitlines()]
        liked = [e for e in ev if e['e'] == 'more_like']
        votes = [e for e in ev if e['e'] == 'vote']
        like_picks = [e for e in ev if e['e'] == 'pick' and e.get('mode') == 'Like']
        love_on_liked = liked and any(v['key'] == liked[0]['key'] and v['vote'] == 'Love' for v in votes)
        print("button visible:", visible, "| hint:", hint, "| more_like:", len(liked), "requeued", liked[0]['requeued'] if liked else None,
              "| Love vote:", bool(love_on_liked), "| Like picks:", len(like_picks), "| errors:", errs)
        ok = visible and len(liked) == 1 and liked[0]['requeued'] >= 1 and love_on_liked and len(like_picks) >= 2 and 'More like' in hint and not errs
        await b.close()
    sys.exit(0 if ok else 1)
asyncio.run(main())
