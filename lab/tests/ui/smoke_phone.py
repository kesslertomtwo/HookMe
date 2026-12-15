# Phone (Pixel 7) emulation against a demo server in Wi-Fi mode: python smoke_phone.py <pc-ip> <pin>
import asyncio, re, sys
from playwright.async_api import async_playwright
IP=sys.argv[1]; PIN=sys.argv[2]; B=f"http://{IP}:5178"
SWIPE = """(dir) => { const el=document.querySelector('#play'); const r=el.getBoundingClientRect();
 const x=r.left+r.width/2, y=r.top+200; const d={up:[0,-120],down:[0,120],left:[-120,0],right:[120,0]}[dir];
 el.dispatchEvent(new PointerEvent('pointerdown',{pointerType:'touch',clientX:x,clientY:y,bubbles:true}));
 el.dispatchEvent(new PointerEvent('pointerup',{pointerType:'touch',clientX:x+d[0],clientY:y+d[1],bubbles:true})); }"""
async def main():
    async with async_playwright() as p:
        b = await p.chromium.launch()
        ctx = await b.new_context(**p.devices["Pixel 7"])
        pg = await ctx.new_page()
        errs=[]; pg.on("pageerror", lambda e: errs.append(str(e)))
        r = await (await ctx.request.get(B+"/api/state")).text(); print("api before pin:", r[:60])
        await pg.goto(B); await pg.screenshot(path="shot-p0-pin.png")
        await pg.fill('input[name=pin]', '000000'); await pg.click('button'); print("wrong:", (await pg.inner_text('.m')))
        await pg.fill('input[name=pin]', PIN); await pg.click('button'); await pg.wait_for_timeout(1500)
        await pg.screenshot(path="shot-p1-setup.png")
        print("hint:", await pg.inner_text('.go .keys'))
        await pg.click('#startBtn'); await pg.wait_for_timeout(2500)
        await pg.screenshot(path="shot-p2-play.png")
        dirs=["up","right","left","right","down"]
        for i in range(40):
            if await pg.is_hidden('#play'): break
            await pg.evaluate(SWIPE, dirs[i%5]); await pg.wait_for_timeout(1000)
        for i in range(8):
            if await pg.is_visible('#playoff'):
                await pg.evaluate("""() => { const el=document.querySelector('#playoff');
                  el.dispatchEvent(new PointerEvent('pointerdown',{pointerType:'touch',clientX:200,clientY:300,bubbles:true}));
                  el.dispatchEvent(new PointerEvent('pointerup',{pointerType:'touch',clientX:60,clientY:300,bubbles:true})); }""")
            await pg.wait_for_timeout(1200)
        await pg.wait_for_selector('#result:not([hidden])', timeout=30000)
        await pg.screenshot(path="shot-p3-result.png")
        await pg.click('#copyBtn'); await pg.wait_for_timeout(300); print("copy:", await pg.inner_text('#exportMsg'))
        await pg.click('#ytBtn'); await pg.wait_for_timeout(800); print("yt:", (await pg.inner_text('#exportMsg'))[:90])
        print("title:", await pg.inner_text('#resultTitle'))
        print("errors:", errs)
        await b.close()
asyncio.run(main())
