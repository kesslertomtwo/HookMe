# Sync between devices: a "PC" and a "phone" (separate storage) through the local relay. The PC turns sync on and
# copies the link; the phone opens it, joins, and gets the PC's run; the phone's next run reaches the PC.
# Run from the repo root (needs `npm install` in relay/): python3 tests/ui/sync.py
import asyncio, functools, http.server, os, re, subprocess, threading, sys
from playwright.async_api import async_playwright
ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
class Q(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a): pass
srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), functools.partial(Q, directory=ROOT))
threading.Thread(target=srv.serve_forever, daemon=True).start()
relay = subprocess.Popen(["node", os.path.join(ROOT, "relay", "dev-server.mjs"), "0"], stdout=subprocess.PIPE, text=True)
port = re.search(r":(\d+)", relay.stdout.readline()).group(1)
ORIGIN = f"http://127.0.0.1:{srv.server_address[1]}"
BASE = f"{ORIGIN}/?demo&nosw&relay=http://127.0.0.1:{port}"

async def device(b, errs, name, mobile):
    ctx = await b.new_context(viewport={"width": 390, "height": 844} if mobile else {"width": 1200, "height": 900}, is_mobile=mobile, has_touch=mobile)
    await ctx.grant_permissions(["clipboard-read", "clipboard-write"], origin=ORIGIN)
    pg = await ctx.new_page()
    pg.on("pageerror", lambda e: errs.append(f"{name}: {e}")); pg.on("console", lambda m: errs.append(f"{name}: {m.text}") if m.type == "error" else None)
    return pg

async def one_run(pg, key):
    await pg.click('[data-go="setup"]'); await pg.wait_for_timeout(300)
    await pg.click("#startBtn"); await pg.wait_for_function("() => document.querySelector('#count').textContent === '1'", timeout=15000)
    for _ in range(4): await pg.keyboard.press(key); await pg.wait_for_timeout(600)
    await pg.click("#finishEarly")
    for _ in range(30):
        if not await pg.is_hidden("#playoff"): await pg.keyboard.press("ArrowLeft")
        if not await pg.is_hidden("#result"): break
        await pg.wait_for_timeout(400)
    await pg.wait_for_selector("#result:not([hidden])", timeout=30000)

async def history_count(pg):
    await pg.click('[data-go="history"]'); await pg.wait_for_timeout(700)
    return await pg.locator("#runs li button").count()

async def main():
    errs = []
    async with async_playwright() as p:
        b = await p.chromium.launch(args=["--autoplay-policy=no-user-gesture-required"])
        pc, phone = await device(b, errs, "pc", False), await device(b, errs, "phone", False)
        for pg in (pc, phone): await pg.goto(BASE); await pg.wait_for_selector("#whoChips .whoChip[data-id]"); await pg.wait_for_timeout(800)
        await one_run(pc, "ArrowUp")
        await pc.click('[data-go="setup"]'); await pc.click("#dataFold summary"); await pc.click("#syncOn")
        await pc.wait_for_function("() => /Link copied/.test(document.querySelector('#syncMsg').textContent)", timeout=15000)
        link = await pc.evaluate("navigator.clipboard.readText()")
        line_pc = await pc.inner_text("#syncLine")
        await phone.goto(link.replace(ORIGIN + "/", BASE.replace("?demo", "?demo", 1)) if "?" not in link else link)
        await phone.wait_for_selector("#syncAsk:not([hidden])", timeout=15000)
        hash_cleared = "#sync=" not in phone.url
        await phone.click("#syncJoin")
        await phone.wait_for_function("() => /^Synced:/.test(document.querySelector('#syncMsg').textContent)", timeout=15000)
        joined = await phone.inner_text("#syncMsg")
        phone_runs = await history_count(phone)
        await one_run(phone, "ArrowRight")
        await phone.wait_for_timeout(5000)                       # the phone syncs ~3 s after a run
        await pc.click('[data-go="setup"]'); await pc.wait_for_timeout(300)
        if not await pc.is_visible("#syncNow"): await pc.click("#dataFold summary")
        await pc.click("#syncNow")
        await pc.wait_for_function("() => /Got 1 run/.test(document.querySelector('#syncMsg').textContent)", timeout=15000)
        pc_runs = await history_count(pc)
        print("pc:", line_pc, "| link:", link[:60] + "…", "| hash cleared on phone:", hash_cleared, "| phone joined:", joined,
              "| phone runs after join:", phone_runs, "| pc runs after phone's run:", pc_runs, "| errors:", errs)
        ok = "#sync=" in link and hash_cleared and phone_runs == 1 and pc_runs == 2 and "1 run came over" in joined and not errs
        await b.close()
    relay.terminate(); srv.shutdown()
    sys.exit(0 if ok else 1)
asyncio.run(main())
