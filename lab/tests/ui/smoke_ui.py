# Headless UI smoke run against a running demo server (.\start.ps1 -Demo). Needs: pip install playwright; playwright install chromium
import asyncio
from playwright.async_api import async_playwright
B="http://127.0.0.1:5178"
async def main():
    async with async_playwright() as p:
        b = await p.chromium.launch(args=["--autoplay-policy=no-user-gesture-required"])
        pg = await b.new_page(viewport={"width":1280,"height":900})
        errs=[]; pg.on("response", lambda r: errs.append("404 "+r.url) if r.status>=400 else None); pg.on("console", lambda m: errs.append(m.text) if m.type=="error" else None); pg.on("pageerror", lambda e: errs.append(str(e)))
        await pg.goto(B); await pg.wait_for_timeout(1500)
        await pg.screenshot(path="shot-1-setup.png", full_page=True)
        await pg.click('.chip[data-g="464"]'); await pg.click('.chip[data-g="464"]')   # Metal -> never
        await pg.fill('#s-budgetMinutes', '1'); await pg.dispatch_event('#s-budgetMinutes','input')
        await pg.click('[data-m="HighBright"]')
        await pg.click('#startBtn'); await pg.wait_for_timeout(2500)
        await pg.screenshot(path="shot-2-play.png")
        keys=["ArrowUp","ArrowRight","ArrowLeft","ArrowRight","ArrowDown","ArrowUp","ArrowRight"]
        for i in range(14):
            await pg.keyboard.press(keys[i%len(keys)]); await pg.wait_for_timeout(900)
        await pg.screenshot(path="shot-3-reveal.png")
        for i in range(12):
            if not await pg.is_hidden('#play'): await pg.keyboard.press("ArrowRight"); await pg.wait_for_timeout(900)
        for i in range(10):
            if not await pg.is_hidden('#playoff'):
                await pg.screenshot(path="shot-4-playoff.png"); await pg.keyboard.press("ArrowLeft")
            await pg.wait_for_timeout(1000)
        await pg.wait_for_selector('#result:not([hidden])', timeout=30000)
        await pg.screenshot(path="shot-5-result.png", full_page=False)
        await pg.click('#ytBtn'); await pg.wait_for_timeout(800)
        print("note:", await pg.inner_text('#exportMsg'))
        await pg.click('[data-go="history"]'); await pg.wait_for_timeout(800)
        print("history:", (await pg.inner_text('#runs'))[:200])
        print("errors:", errs)
        await b.close()
asyncio.run(main())
