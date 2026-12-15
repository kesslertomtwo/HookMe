using System.Collections.Concurrent;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;

namespace HookMe;

/// <summary>
/// Wi-Fi mode guard. The PC itself (loopback) always gets in. Any other device must enter the 6-digit PIN
/// printed in the PowerShell window once; it then gets a long-lived cookie holding a random key kept in the
/// data folder, so later restarts don't ask again. Five wrong PINs from one address lock it out for 10 minutes.
/// </summary>
public sealed class LanGate
{
    public const string Cookie = "hm_key";
    const int MaxFailures = 5;
    static readonly TimeSpan Lockout = TimeSpan.FromMinutes(10);

    public string Pin { get; }
    readonly string _key;
    readonly ConcurrentDictionary<string, (int count, DateTime first)> _failures = new();

    public LanGate(string dataDir, string? pin = null)
    {
        var keyPath = Path.Combine(dataDir, "lan-key.txt");
        if (!File.Exists(keyPath))
            File.WriteAllText(keyPath, Convert.ToBase64String(RandomNumberGenerator.GetBytes(32)).TrimEnd('=').Replace('+', '-').Replace('/', '_'));
        _key = File.ReadAllText(keyPath).Trim();
        Pin = pin ?? RandomNumberGenerator.GetInt32(0, 1_000_000).ToString("D6");
    }

    public static bool IsLocal(HttpContext ctx) => ctx.Connection.RemoteIpAddress is { } ip && IPAddress.IsLoopback(ip);

    bool HasKey(HttpContext ctx) => ctx.Request.Cookies.TryGetValue(Cookie, out var v) && v is not null &&
        CryptographicOperations.FixedTimeEquals(Encoding.UTF8.GetBytes(v), Encoding.UTF8.GetBytes(_key));

    public async Task InvokeAsync(HttpContext ctx, Func<Task> next)
    {
        if (IsLocal(ctx) || HasKey(ctx)) { await next(); return; }

        var who = ctx.Connection.RemoteIpAddress?.ToString() ?? "?";
        if (_failures.TryGetValue(who, out var f) && DateTime.UtcNow - f.first > Lockout) _failures.TryRemove(who, out _);
        bool locked = _failures.TryGetValue(who, out f) && f.count >= MaxFailures;

        if (ctx.Request.Path == "/unlock" && HttpMethods.IsPost(ctx.Request.Method))
        {
            if (locked) { await Page(ctx, 429, "Too many wrong PINs. Wait 10 minutes."); return; }
            var form = await ctx.Request.ReadFormAsync();
            var pin = form["pin"].ToString().Trim();
            if (pin.Length == 6 && CryptographicOperations.FixedTimeEquals(Encoding.ASCII.GetBytes(pin), Encoding.ASCII.GetBytes(Pin)))
            {
                _failures.TryRemove(who, out _);
                ctx.Response.Cookies.Append(Cookie, _key, new CookieOptions
                { HttpOnly = true, SameSite = SameSiteMode.Strict, MaxAge = TimeSpan.FromDays(180), Path = "/" });
                ctx.Response.Redirect("/");
                return;
            }
            _failures.AddOrUpdate(who, _ => (1, DateTime.UtcNow), (_, old) => (old.count + 1, old.first));
            await Page(ctx, 401, "Wrong PIN. It's shown in the PowerShell window on your PC.");
            return;
        }

        if (ctx.Request.Path.StartsWithSegments("/api") || ctx.Request.Path.StartsWithSegments("/clips"))
        {
            ctx.Response.StatusCode = 401;
            await ctx.Response.WriteAsJsonAsync(new { error = "Locked: enter the PIN first." });
            return;
        }
        await Page(ctx, locked ? 429 : 200, locked ? "Too many wrong PINs. Wait 10 minutes." : null);
    }

    static Task Page(HttpContext ctx, int status, string? message)
    {
        ctx.Response.StatusCode = status;
        ctx.Response.ContentType = "text/html; charset=utf-8";
        var msg = message == null ? "" : $"<p class=m>{WebUtility.HtmlEncode(message)}</p>";
        return ctx.Response.WriteAsync($$"""
            <!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
            <title>HookMe: unlock</title><style>
            body{margin:0;min-height:100vh;display:grid;place-items:center;background:#16121d;color:#f4eef9;font:17px/1.5 system-ui,sans-serif}
            form{width:min(90vw,360px);text-align:center}h1{font-size:34px;margin:0 0 8px}h1 span{color:#ff6b4a}
            input{width:100%;font:700 32px/1 system-ui;letter-spacing:10px;text-align:center;padding:14px;border-radius:12px;border:2px solid #3a2f49;background:#211a2b;color:inherit;box-sizing:border-box}
            button{margin-top:14px;width:100%;padding:16px;border:0;border-radius:12px;background:#ff6b4a;color:#1b0e09;font:700 18px system-ui}
            .m{color:#ffd166}p{color:#a99bb8}</style></head><body>
            <form method="post" action="/unlock"><h1>Hook<span>Me</span></h1>
            <p>Enter the 6-digit PIN shown in the PowerShell window on your PC. This phone will be remembered.</p>{{msg}}
            <input name="pin" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" autocomplete="one-time-code" autofocus required>
            <button>Unlock</button></form></body></html>
            """);
    }

    /// <summary>The PC's addresses a phone on the same Wi-Fi can use (IPv4, up, not loopback/virtual-looking).</summary>
    public static List<string> LanAddresses() =>
        NetworkInterface.GetAllNetworkInterfaces()
            .Where(n => n.OperationalStatus == OperationalStatus.Up && n.NetworkInterfaceType is not NetworkInterfaceType.Loopback and not NetworkInterfaceType.Tunnel)
            .Where(n => !n.Description.Contains("Virtual", StringComparison.OrdinalIgnoreCase) && !n.Description.Contains("Hyper-V", StringComparison.OrdinalIgnoreCase))
            .SelectMany(n => n.GetIPProperties().UnicastAddresses)
            .Where(a => a.Address.AddressFamily == AddressFamily.InterNetwork && !IPAddress.IsLoopback(a.Address) && !a.Address.ToString().StartsWith("169.254."))
            .Select(a => a.Address.ToString()).Distinct().ToList();
}
