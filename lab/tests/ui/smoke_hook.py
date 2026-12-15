# Phone emulation exercising double-tap (Hooked), hold (replay) and swipes: python smoke_hook.py <pc-ip> <pin>
import asyncio, sys, json
from playwright.async_api import async_playwright
IP=sys.argv[1]; PIN=sys.argv[2]; B=f"http://{IP}:5178"
PTR = """([kind, dx, dy, holdMs]) => new Promise(res => { const el=document.querySelector('#pulse'); const r=el.getBoundingClientRect();
 const x=r.left+r.width/2, y=r.top+r.height/2;
 el.dispatchEvent(new PointerEvent('pointerdown',{pointerType:'touch',clientX:x,clientY:y,bubbles:true}));
 setTimeout(()=>{ el.dispatchEvent(new PointerEvent('pointerup',{pointerType:'touch',clientX:x+dx,clientY:y+dy,bubbles:true})); res(); }, holdMs); })"""
async def main():
    async with async_playwright() as p:
        b = await p.chromium.launch()
        ctx = await b.new_context(**p.devices["Pixel 7"]); pg = await ctx.new_page()
        errs=[]; pg.on("pageerror", lambda e: errs.append(str(e)))
        await pg.goto(B); await pg.fill('input[name=pin]', PIN); await pg.click('button'); await pg.wait_for_timeout(1500)
        print("stats before:", await pg.inner_text('#hookStats'))
        await pg.click('#startBtn'); await pg.wait_for_timeout(2500)
        await pg.screenshot(path="shot-h1-play.png")
        seq = ["hold","double","up","right","double","left","right","down","up","double"]
        for i in range(40):
            if await pg.is_hidden('#play'): break
            g = seq[i % len(seq)]
            if g == "hold":
                await pg.evaluate(PTR, ["t",0,0,600]); await pg.wait_for_timeout(300)
                await pg.evaluate(PTR, ["t",0,-120,40])   # then love
            elif g == "double":
                await pg.evaluate(PTR, ["t",0,0,30]); await pg.wait_for_timeout(120); await pg.evaluate(PTR, ["t",0,0,30])
            else:
                d={"up":(0,-120),"down":(0,120),"left":(-120,0),"right":(120,0)}[g]
                await pg.evaluate(PTR, ["t",d[0],d[1],40])
            await pg.wait_for_timeout(1100)
        for i in range(10):
            if await pg.is_visible('#playoff'): await pg.click('#duelA')
            await pg.wait_for_timeout(900)
        await pg.wait_for_selector('#result:not([hidden])', timeout=30000)
        print("top of playlist:", (await pg.inner_text('#tracks'))[:160].replace('\n',' | '))
        await pg.click('[data-go="setup"]'); await pg.wait_for_timeout(5600)
        print("stats after:", await pg.inner_text('#hookStats'))
        print("errors:", errs)
        await b.close()
asyncio.run(main())
