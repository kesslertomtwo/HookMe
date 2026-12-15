# Demo-mode browser run: idle fingerprinting + fingerprint check (calibration). Start: .\\start.ps1 -Demo
import os; DATA = os.environ.get("HOOKME_DATA", os.path.join(os.environ.get("LOCALAPPDATA", "/tmp"), "HookMe-demo"))
import asyncio, json
from playwright.async_api import async_playwright
async def main():
    async with async_playwright() as p:
        b = await p.chromium.launch()
        pg = await b.new_page(viewport={"width":1280,"height":1000}); errs=[]
        pg.on("pageerror", lambda e: errs.append(str(e))); pg.on("console", lambda m: errs.append(m.text) if m.type=="error" else None)
        await pg.goto("http://127.0.0.1:5178"); await pg.wait_for_timeout(25000)
        tr = json.load(open(''+DATA+'/tracks.json')) if __import__('os').path.exists(''+DATA+'/tracks.json') else {}
        st = await (await pg.request.get("http://127.0.0.1:5178/api/analysis/todo?count=20")).json()
        print("after 25s idle: todo left", len(st))
        await pg.click('#calBtn')
        for i in range(120):
            await pg.wait_for_timeout(2000)
            c = await (await pg.request.get("http://127.0.0.1:5178/api/calibration")).json()
            if not c["running"] and c["result"]: break
        await pg.wait_for_timeout(4500)
        print("calibration:", await pg.inner_text('#calStatus'))
        print("errors:", errs[:3])
        await b.close()
asyncio.run(main())
