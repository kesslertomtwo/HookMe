# Tap-to-first-sample timing on ?demo with 4x CPU throttle. Run: python3 tests/ui/first_sample.py <repo root>
# click Start -> first sample shown (#count == "1"), after the setup screen has been open ~3 s, 2 runs, demo catalog
import asyncio, functools, http.server, threading, sys
from playwright.async_api import async_playwright
ROOT = sys.argv[1]
class Q(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a): pass
srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), functools.partial(Q, directory=ROOT))
threading.Thread(target=srv.serve_forever, daemon=True).start()
async def main():
    async with async_playwright() as p:
        b = await p.chromium.launch(args=["--autoplay-policy=no-user-gesture-required"])
        ctx = await b.new_context(viewport={"width": 412, "height": 915}, is_mobile=True, has_touch=True)
        pg = await ctx.new_page()
        # Throttle the CPU like a mid-range phone.
        cdp = await ctx.new_cdp_session(pg); await cdp.send("Emulation.setCPUThrottlingRate", {"rate": 4})
        out = []
        for run in range(3):
            await pg.goto(f"http://127.0.0.1:{srv.server_address[1]}/?demo"); await pg.wait_for_selector("#genres .chip", state="attached", timeout=30000)
            if run == 0: await pg.wait_for_function("() => /ready \\(\\d+/.test(document.querySelector('#cacheLine').textContent)", timeout=120000)
            await pg.wait_for_timeout(3000)
            t = await pg.evaluate("""() => new Promise(res => { const t0 = performance.now();
              const ob = new MutationObserver(() => { if (document.querySelector('#count').textContent === '1') { ob.disconnect(); res(performance.now() - t0); } });
              ob.observe(document.querySelector('#count'), { childList: true, characterData: true, subtree: true });
              document.querySelector('#startBtn').click(); })""")
            out.append(round(t))
            await pg.click('#finishEarly'); await pg.wait_for_selector('#result:not([hidden])', timeout=60000)
        print("tap -> first sample (ms, 4x CPU throttle):", out)
        await b.close()
asyncio.run(main())
