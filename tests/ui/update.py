# Update path: a phone on version A gets version B. Copies the repo to a temp folder, serves it, changes a shipped
# file + rebuilds sw.js, and checks the open page switches to B by itself (on the setup screen).
import asyncio, functools, http.server, os, shutil, subprocess, sys, tempfile, threading
from playwright.async_api import async_playwright
ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
tmp = tempfile.mkdtemp()
for d in ["app", "engine", "tools"]: shutil.copytree(os.path.join(ROOT, d), os.path.join(tmp, d))
for f in ["index.html", "manifest.webmanifest", "sw.js"]: shutil.copy(os.path.join(ROOT, f), tmp)
class Q(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a): pass
    def end_headers(self): self.send_header("Cache-Control", "no-cache"); super().end_headers()
srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), functools.partial(Q, directory=tmp))
threading.Thread(target=srv.serve_forever, daemon=True).start()
U = f"http://127.0.0.1:{srv.server_address[1]}/?demo"
async def main():
    async with async_playwright() as p:
        b = await p.chromium.launch()
        pg = await (await b.new_context()).new_page()
        await pg.goto(U); await pg.wait_for_selector("#genres .chip", state="attached")
        await pg.evaluate("navigator.serviceWorker.ready")
        await pg.reload(); await pg.wait_for_selector("#genres .chip", state="attached")   # now controlled by A
        a = await pg.evaluate("caches.keys()")
        with open(os.path.join(tmp, "app/app.css"), "a") as f: f.write("\n.__version_b{}\n")
        subprocess.run(["node", os.path.join(tmp, "tools/build-sw.mjs")], check=True, capture_output=True)
        async with pg.expect_navigation(timeout=20000):
            await pg.evaluate("navigator.serviceWorker.getRegistration().then(r => r.update())")
        await pg.wait_for_selector("#genres .chip", state="attached")
        css = await pg.evaluate("fetch('app/app.css').then(r => r.text())")
        bkeys = await pg.evaluate("caches.keys()")
        print("A:", a, "-> B:", bkeys, "| new CSS served:", "__version_b" in css)
        await b.close()
        ok = "__version_b" in css and a != bkeys and len(bkeys) == 1
    srv.shutdown(); shutil.rmtree(tmp)
    sys.exit(0 if ok else 1)
asyncio.run(main())
