using System.Net;
using System.Text;
using Microsoft.AspNetCore.Http;

namespace HookMe.Tests;

public static class LanGateTests
{
    static DefaultHttpContext Ctx(string path, string ip = "192.168.1.50", string method = "GET", string? form = null, string? cookie = null)
    {
        var c = new DefaultHttpContext();
        c.Connection.RemoteIpAddress = IPAddress.Parse(ip);
        c.Request.Path = path;
        c.Request.Method = method;
        c.Response.Body = new MemoryStream();
        if (form != null)
        {
            c.Request.ContentType = "application/x-www-form-urlencoded";
            c.Request.Body = new MemoryStream(Encoding.UTF8.GetBytes(form));
        }
        if (cookie != null) c.Request.Headers.Cookie = cookie;
        return c;
    }

    static async Task<(bool passed, DefaultHttpContext ctx)> Run(LanGate g, DefaultHttpContext c)
    {
        bool passed = false;
        await g.InvokeAsync(c, () => { passed = true; return Task.CompletedTask; });
        return (passed, c);
    }

    [Test] public static async Task Pc_itself_is_never_gated()
    {
        var g = new LanGate(Tmp.Dir(), "123456");
        Assert.True((await Run(g, Ctx("/api/state", "127.0.0.1"))).passed);
        Assert.True((await Run(g, Ctx("/api/state", "::1"))).passed);
    }

    [Test] public static async Task Phone_sees_pin_page_and_api_is_locked()
    {
        var g = new LanGate(Tmp.Dir(), "123456");
        var (passed, page) = await Run(g, Ctx("/"));
        Assert.False(passed); Assert.Equal(200, page.Response.StatusCode);
        Assert.True(page.Response.ContentType!.StartsWith("text/html"));
        var (p2, api) = await Run(g, Ctx("/api/state"));
        Assert.False(p2); Assert.Equal(401, api.Response.StatusCode);
        var (p3, clip) = await Run(g, Ctx("/clips/dz%3A1"));
        Assert.False(p3); Assert.Equal(401, clip.Response.StatusCode);
    }

    [Test] public static async Task Right_pin_sets_cookie_that_survives_restart()
    {
        var dir = Tmp.Dir();
        var g = new LanGate(dir, "123456");
        var (_, ok) = await Run(g, Ctx("/unlock", method: "POST", form: "pin=123456"));
        Assert.Equal(302, ok.Response.StatusCode);
        var setCookie = ok.Response.Headers.SetCookie.ToString();
        Assert.True(setCookie.Contains(LanGate.Cookie + "=") && setCookie.Contains("httponly", StringComparison.OrdinalIgnoreCase));
        var cookie = setCookie.Split(';')[0];

        var restarted = new LanGate(dir, "999999");   // new PIN after restart, same key on disk
        Assert.True((await Run(restarted, Ctx("/api/state", cookie: cookie))).passed);
        Assert.False((await Run(restarted, Ctx("/api/state", cookie: LanGate.Cookie + "=forged"))).passed);
    }

    [Test] public static async Task Five_wrong_pins_lock_out_that_address()
    {
        var g = new LanGate(Tmp.Dir(), "123456");
        for (int i = 0; i < 5; i++)
            Assert.Equal(401, (await Run(g, Ctx("/unlock", method: "POST", form: "pin=000000"))).ctx.Response.StatusCode);
        Assert.Equal(429, (await Run(g, Ctx("/unlock", method: "POST", form: "pin=123456"))).ctx.Response.StatusCode, "locked even with the right PIN");
        Assert.Equal(302, (await Run(g, Ctx("/unlock", "192.168.1.51", "POST", "pin=123456"))).ctx.Response.StatusCode, "other devices unaffected");
    }

    [Test] public static void Pins_are_six_digits()
    {
        for (int i = 0; i < 20; i++)
        {
            var pin = new LanGate(Tmp.Dir()).Pin;
            Assert.True(pin.Length == 6 && pin.All(char.IsDigit), pin);
        }
    }
}
