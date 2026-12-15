# Two emulated phones converge over two sessions (Wi-Fi mode, demo): python smoke_converge.py <pc-ip> <pin>
import asyncio, sys, re
from playwright.async_api import async_playwright
IP=sys.argv[1]; PIN=sys.argv[2]; B=f"http://{IP}:5178"
SW = """([sel, dir]) => { const el=document.querySelector(sel); const r=el.getBoundingClientRect(); const x=r.left+r.width/2, y=r.top+200;
 const d={up:[0,-120],down:[0,120],left:[-120,0],right:[120,0]}[dir];
 el.dispatchEvent(new PointerEvent('pointerdown',{pointerType:'touch',clientX:x,clientY:y,bubbles:true}));
 el.dispatchEvent(new PointerEvent('pointerup',{pointerType:'touch',clientX:x+d[0],clientY:y+d[1],bubbles:true})); }"""
async def unlock(ctx):
    pg = await ctx.new_page(); errs=[]; pg.on("pageerror", lambda e: errs.append(str(e)))
    await pg.goto(B); await pg.fill('input[name=pin]', PIN); await pg.click('button'); await pg.wait_for_timeout(1200)
    return pg, errs
async def session(p, b, round_no, partner_plan):
    host_ctx = await b.new_context(**p.devices["Pixel 7"]); part_ctx = await b.new_context(**p.devices["Pixel 7"])
    host, he = await unlock(host_ctx); part, pe = await unlock(part_ctx)
    await host.click('[data-mode="converge"]'); await host.click('#startBtn'); await host.wait_for_timeout(1500)
    banner = await host.inner_text('#joinBanner'); code = re.search(r'\b(\d{4})\b', banner).group(1)
    if round_no == 1: await host.screenshot(path="shot-c1-host-code.png")
    await part.click('[data-go="join"]'); await part.wait_for_timeout(600)
    if round_no == 1:
        await part.fill('#joinNewName', 'Sam'); await part.click('#joinAdd'); await part.wait_for_timeout(600)
    else:
        await part.select_option('#joinWho', label='Sam')
    await part.fill('#joinCode', code); await part.click('#joinForm .big'); await part.wait_for_timeout(1500)
    host_dirs = ["up","right","left","right","up","down","right","up"]
    i = 0; last = None
    for _ in range(500):
        if await host.is_hidden('#play'): break
        cnt = await part.inner_text('#rCount')
        if cnt and cnt != last:
            last = cnt
            await part.evaluate(SW, ['#remote', partner_plan[i % len(partner_plan)]])
            await host.evaluate(SW, ['#play', host_dirs[i % len(host_dirs)]]); i += 1
            if i == 4 and round_no == 1:
                await part.screenshot(path="shot-c2-partner.png"); await host.screenshot(path="shot-c3-host-live.png")
        await host.wait_for_timeout(300)
    for _ in range(10):
        if await host.is_visible('#playoff'): await host.click('#duelA')
        await host.wait_for_timeout(900)
    await host.wait_for_selector('#result:not([hidden])', timeout=30000)
    await part.wait_for_selector('#result:not([hidden])', timeout=10000)
    print(f"round {round_no}: samples voted {i}")
    print("  host  :", await host.inner_text('#matchBanner'), "|", await host.inner_text('#resultTitle'))
    print("  partner:", await part.inner_text('#matchBanner'), "|", (await part.inner_text('#tracks'))[:90].replace('\n',' | '))
    if round_no == 2: await part.screenshot(path="shot-c4-partner-result.png")
    print("  errors:", he + pe)
    await host_ctx.close(); await part_ctx.close()
async def main():
    async with async_playwright() as p:
        b = await p.chromium.launch()
        await session(p, b, 1, ["down","left","up","left","right","left","down","up"])   # some disagreement
        await session(p, b, 2, ["up","right","left","right","up","down","right","up"])   # mirrors host = full agreement
        await b.close()
asyncio.run(main())
