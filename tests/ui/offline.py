# Installable app check: the service worker caches the shell; with the network off the app still opens and starts a
# demo session from IndexedDB. Run from the repo root: python3 tests/ui/offline.py
import asyncio, functools, http.server, os, threading, sys
from playwright.async_api import async_playwright
ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
class Q(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a): pass
srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), functools.partial(Q, directory=ROOT))
threading.Thread(target=srv.serve_forever, daemon=True).start()
U = f"http://127.0.0.1:{srv.server_address[1]}/?demo"
async def main():
    async with async_playwright() as p:
        b = await p.chromium.launch(args=["--autoplay-policy=no-user-gesture-required"])
        ctx = await b.new_context(viewport={"width": 390, "height": 844}, is_mobile=True, has_touch=True)
        pg = await ctx.new_page(); errs = []
        pg.on("pageerror", lambda e: errs.append(str(e)))
        await pg.goto(U); await pg.wait_for_selector("#genres .chip", state="attached", timeout=30000)
        await pg.evaluate("navigator.serviceWorker.ready")
        await pg.wait_for_function("() => /ready \\(\\d+/.test(document.querySelector('#cacheLine').textContent)", timeout=120000)
        n = await pg.evaluate("caches.keys().then(k => Promise.all(k.map(n => caches.open(n).then(c => c.keys())))).then(a => a.flat().length)")
        await ctx.set_offline(True)
        await pg.reload(); await pg.wait_for_selector("#genres .chip", state="attached", timeout=15000)
        await pg.wait_for_timeout(1500)
        await pg.click('#startBtn'); await pg.wait_for_function("() => document.querySelector('#count').textContent === '1'", timeout=15000)
        ok = await pg.evaluate("!!navigator.serviceWorker.controller")
        manifest = await pg.evaluate("fetch('manifest.webmanifest').then(r => r.json()).then(m => m.name)")
        print("cached files:", n, "| controlled:", ok, "| offline start: ok | manifest:", manifest, "| errors:", errs)
        await b.close()
        sys.exit(1 if errs or not ok else 0)
asyncio.run(main())
