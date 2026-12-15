using System.Net.Http.Headers;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace HookMe;

/// <summary>Encrypts tokens with Windows DPAPI (current user). Elsewhere it stores plain text and says so.</summary>
public static class SecretStore
{
    public static bool Encrypted => OperatingSystem.IsWindows();

    public static void Write(string path, string secret)
    {
        var bytes = Encoding.UTF8.GetBytes(secret);
        File.WriteAllBytes(path, Encrypted ? Dpapi(bytes, protect: true) : bytes);
    }

    public static string? Read(string path)
    {
        if (!File.Exists(path)) return null;
        var bytes = File.ReadAllBytes(path);
        try { return Encoding.UTF8.GetString(Encrypted ? Dpapi(bytes, protect: false) : bytes); }
        catch (CryptographicException) { return null; }
    }

    [StructLayout(LayoutKind.Sequential)] struct Blob { public int Size; public IntPtr Data; }
    [DllImport("crypt32.dll", SetLastError = true)]
    static extern bool CryptProtectData(ref Blob input, string? desc, IntPtr entropy, IntPtr reserved, IntPtr prompt, int flags, ref Blob output);
    [DllImport("crypt32.dll", SetLastError = true)]
    static extern bool CryptUnprotectData(ref Blob input, IntPtr desc, IntPtr entropy, IntPtr reserved, IntPtr prompt, int flags, ref Blob output);
    [DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr p);

    static byte[] Dpapi(byte[] data, bool protect)
    {
        var input = new Blob { Size = data.Length, Data = Marshal.AllocHGlobal(Math.Max(1, data.Length)) };
        var output = new Blob();
        try
        {
            Marshal.Copy(data, 0, input.Data, data.Length);
            const int UiForbidden = 0x1;
            bool ok = protect
                ? CryptProtectData(ref input, "HookMe", IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, UiForbidden, ref output)
                : CryptUnprotectData(ref input, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, UiForbidden, ref output);
            if (!ok) throw new CryptographicException(Marshal.GetLastWin32Error());
            var result = new byte[output.Size];
            Marshal.Copy(output.Data, result, 0, output.Size);
            return result;
        }
        finally
        {
            Marshal.FreeHGlobal(input.Data);
            if (output.Data != IntPtr.Zero) LocalFree(output.Data);
        }
    }
}

public sealed record YouTubeExport(string PlaylistUrl, int Added, List<string> NotFound, int QuotaUsed);

/// <summary>
/// YouTube Data API v3 with the installed-app OAuth flow (PKCE, loopback redirect).
/// Quota: search = 100 units, insert = 50, daily default 10,000; matches are cached to save quota.
/// </summary>
public sealed class YouTubeService
{
    public const int SearchCost = 100, InsertCost = 50, DailyQuota = 10_000;
    const string Scope = "https://www.googleapis.com/auth/youtube";
    readonly AppStore _store;
    readonly HttpClient _http;
    readonly string _tokenPath, _clientPath;
    (string state, string verifier, string redirect)? _pending;
    (string token, DateTimeOffset expires)? _access;

    public YouTubeService(AppStore store, HttpClient http)
    {
        _store = store; _http = http;
        _tokenPath = Path.Combine(store.DataDir, "youtube-token.bin");
        _clientPath = Path.Combine(store.DataDir, "youtube-client.json");
    }

    public bool HasClient => LoadClient() != null;
    public bool Connected => SecretStore.Read(_tokenPath) != null;
    public string ClientPath => _clientPath;

    /// <summary>Reads the JSON Google Cloud gives you for a Desktop OAuth client ({"installed":{...}}).</summary>
    public (string id, string secret)? LoadClient()
    {
        if (!File.Exists(_clientPath)) return null;
        using var doc = JsonDocument.Parse(File.ReadAllText(_clientPath));
        var root = doc.RootElement;
        var c = root.TryGetProperty("installed", out var i) ? i : root.TryGetProperty("web", out var w) ? w : root;
        return c.TryGetProperty("client_id", out var id) ? (id.GetString()!, c.TryGetProperty("client_secret", out var s) ? s.GetString() ?? "" : "") : null;
    }

    public string BeginAuth(string redirectUri)
    {
        var client = LoadClient() ?? throw new InvalidOperationException($"Put your Google OAuth client JSON at {_clientPath}");
        var verifier = Base64Url(RandomNumberGenerator.GetBytes(32));
        var challenge = Base64Url(SHA256.HashData(Encoding.ASCII.GetBytes(verifier)));
        var state = Base64Url(RandomNumberGenerator.GetBytes(16));
        _pending = (state, verifier, redirectUri);
        return "https://accounts.google.com/o/oauth2/v2/auth?response_type=code&access_type=offline&prompt=consent"
             + $"&client_id={Uri.EscapeDataString(client.id)}&redirect_uri={Uri.EscapeDataString(redirectUri)}"
             + $"&scope={Uri.EscapeDataString(Scope)}&code_challenge={challenge}&code_challenge_method=S256&state={state}";
    }

    public async Task CompleteAuthAsync(string code, string state, CancellationToken ct)
    {
        if (_pending is not { } p || !CryptographicOperations.FixedTimeEquals(Encoding.ASCII.GetBytes(p.state), Encoding.ASCII.GetBytes(state)))
            throw new InvalidOperationException("Sign-in state mismatch; start again from the app.");
        var client = LoadClient()!.Value;
        var json = await TokenRequestAsync(new()
        {
            ["grant_type"] = "authorization_code", ["code"] = code, ["redirect_uri"] = p.redirect,
            ["client_id"] = client.id, ["client_secret"] = client.secret, ["code_verifier"] = p.verifier,
        }, ct);
        _pending = null;
        if (!json.TryGetProperty("refresh_token", out var rt)) throw new InvalidOperationException("Google returned no refresh token.");
        SecretStore.Write(_tokenPath, rt.GetString()!);
        SetAccess(json);
    }

    public void Disconnect() { File.Delete(_tokenPath); _access = null; }

    async Task<string> AccessTokenAsync(CancellationToken ct)
    {
        if (_access is { } a && a.expires > DateTimeOffset.UtcNow.AddMinutes(1)) return a.token;
        var refresh = SecretStore.Read(_tokenPath) ?? throw new InvalidOperationException("YouTube is not connected.");
        var client = LoadClient() ?? throw new InvalidOperationException("YouTube client file missing.");
        try
        {
            SetAccess(await TokenRequestAsync(new()
            { ["grant_type"] = "refresh_token", ["refresh_token"] = refresh, ["client_id"] = client.id, ["client_secret"] = client.secret }, ct));
        }
        catch (HttpRequestException)
        {
            // Google expires refresh tokens after 7 days while the OAuth app is in "Testing" status.
            Disconnect();
            throw new InvalidOperationException("YouTube sign-in expired. Connect again (see YOUTUBE_SETUP.md, step 6, to stop this weekly).");
        }
        return _access!.Value.token;
    }

    void SetAccess(JsonElement json) =>
        _access = (json.GetProperty("access_token").GetString()!, DateTimeOffset.UtcNow.AddSeconds(json.GetProperty("expires_in").GetInt32()));

    async Task<JsonElement> TokenRequestAsync(Dictionary<string, string> form, CancellationToken ct)
    {
        using var resp = await _http.PostAsync("https://oauth2.googleapis.com/token", new FormUrlEncodedContent(form), ct);
        var body = await resp.Content.ReadAsStringAsync(ct);
        if (!resp.IsSuccessStatusCode) throw new HttpRequestException($"Google token error: {body}");
        return JsonDocument.Parse(body).RootElement.Clone();
    }

    // ---- quota (resets at midnight Pacific) ----
    sealed class Quota { public string Day { get; set; } = ""; public int Used { get; set; } }

    static string PacificDay()
    {
        foreach (var id in new[] { "America/Los_Angeles", "Pacific Standard Time" })
            try { return TimeZoneInfo.ConvertTime(DateTimeOffset.UtcNow, TimeZoneInfo.FindSystemTimeZoneById(id)).ToString("yyyy-MM-dd"); }
            catch (TimeZoneNotFoundException) { }
        return DateTimeOffset.UtcNow.AddHours(-8).ToString("yyyy-MM-dd");
    }

    public int QuotaLeft()
    {
        var q = _store.Load<Quota>("yt-quota");
        return q == null || q.Day != PacificDay() ? DailyQuota : DailyQuota - q.Used;
    }

    void Spend(int units)
    {
        var q = _store.Load<Quota>("yt-quota") ?? new Quota();
        if (q.Day != PacificDay()) q = new Quota { Day = PacificDay() };
        q.Used += units;
        _store.Save("yt-quota", q);
    }

    public int EstimateCost(IEnumerable<PlaylistItem> items) =>
        InsertCost + items.Sum(i => InsertCost + (_store.Locked(() => _store.YouTubeMatches.ContainsKey(i.Track.Key)) ? 0 : SearchCost));

    public async Task<YouTubeExport> ExportAsync(RunRecord run, string title, CancellationToken ct)
    {
        var items = run.Playlist;
        int cost = EstimateCost(items);
        if (cost > QuotaLeft())
            throw new InvalidOperationException($"This export needs about {cost} YouTube quota units; {QuotaLeft()} left today (resets midnight Pacific). Try a shorter playlist or tomorrow.");
        int spent = 0;
        var token = await AccessTokenAsync(ct);
        var created = await PostAsync("playlists?part=snippet,status", new
        {
            snippet = new { title, description = $"Made by HookMe from {run.Votes.Count} gut calls on {run.StartedAt:yyyy-MM-dd}." },
            status = new { privacyStatus = "private" },
        }, token, ct);
        spent += InsertCost; Spend(InsertCost);
        var playlistId = created.GetProperty("id").GetString()!;

        int added = 0;
        var notFound = new List<string>();
        foreach (var item in items)
        {
            var t = item.Track;
            var videoId = _store.Locked(() => _store.YouTubeMatches.GetValueOrDefault(t.Key));
            if (videoId == null)
            {
                var res = await GetAsync($"search?part=snippet&type=video&videoCategoryId=10&maxResults=6&q={Uri.EscapeDataString($"{t.Artist} {t.Title}")}", token, ct);
                spent += SearchCost; Spend(SearchCost);
                videoId = PickOfficial(res, t.Artist, t.Title) ?? "";
                _store.Locked(() => _store.YouTubeMatches[t.Key] = videoId);
            }
            if (videoId == "") { notFound.Add($"{t.Artist} – {t.Title}"); continue; }
            await PostAsync("playlistItems?part=snippet", new
            {
                snippet = new { playlistId, resourceId = new { kind = "youtube#video", videoId } },
            }, token, ct);
            spent += InsertCost; Spend(InsertCost);
            added++;
        }
        _store.SaveAll();
        return new YouTubeExport($"https://www.youtube.com/playlist?list={playlistId}", added, notFound, spent);
    }

    async Task<JsonElement> GetAsync(string path, string token, CancellationToken ct)
    {
        using var req = new HttpRequestMessage(HttpMethod.Get, "https://www.googleapis.com/youtube/v3/" + path);
        req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
        return await SendAsync(req, ct);
    }

    async Task<JsonElement> PostAsync(string path, object body, string token, CancellationToken ct)
    {
        using var req = new HttpRequestMessage(HttpMethod.Post, "https://www.googleapis.com/youtube/v3/" + path)
        { Content = new StringContent(JsonSerializer.Serialize(body), Encoding.UTF8, "application/json") };
        req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
        return await SendAsync(req, ct);
    }

    async Task<JsonElement> SendAsync(HttpRequestMessage req, CancellationToken ct)
    {
        using var resp = await _http.SendAsync(req, ct);
        var body = await resp.Content.ReadAsStringAsync(ct);
        if (!resp.IsSuccessStatusCode)
            throw new InvalidOperationException(body.Contains("quotaExceeded") ? "YouTube daily quota used up; try again after midnight Pacific." : $"YouTube API error {(int)resp.StatusCode}: {body}");
        return JsonDocument.Parse(body).RootElement.Clone();
    }

    internal static string? PickOfficial(JsonElement searchResult, string artist, string title)
    {
        string? best = null; double bestScore = double.MinValue;
        foreach (var it in searchResult.GetProperty("items").EnumerateArray())
        {
            var sn = it.GetProperty("snippet");
            var id = it.GetProperty("id").GetProperty("videoId").GetString();
            var sc = ScoreOfficial(WebDecode(sn.GetProperty("title").GetString()), WebDecode(sn.GetProperty("channelTitle").GetString()), artist, title);
            if (sc > bestScore) { bestScore = sc; best = id; }
        }
        return bestScore >= 2 ? best : null;   // below this it's probably a cover or a fan upload
    }

    static string WebDecode(string? s) => System.Net.WebUtility.HtmlDecode(s ?? "");

    /// <summary>
    /// Prefers official sources: YouTube's auto-generated "Artist - Topic" channels (label-supplied audio),
    /// VEVO, and the artist's own channel; penalises covers, karaoke, live, sped-up and reaction uploads.
    /// </summary>
    public static double ScoreOfficial(string videoTitle, string channel, string artist, string title)
    {
        string vt = videoTitle.ToLowerInvariant(), ch = channel.ToLowerInvariant();
        string na = ItunesPreviews.Norm(artist), nt = ItunesPreviews.Norm(title), nch = ItunesPreviews.Norm(channel);
        double s = 0;
        if (!ItunesPreviews.Norm(videoTitle).Contains(nt)) s -= 4;          // wrong song
        if (ch.EndsWith(" - topic") && nch.StartsWith(na)) s += 6;
        else if (ch.Contains("vevo") && nch.StartsWith(na)) s += 5;
        else if (nch == na || nch == na + "official" || nch == "the" + na) s += 4;
        else if (ch.Contains("vevo")) s += 1;
        if (vt.Contains("official")) s += 1.5;
        if (vt.Contains(artist.ToLowerInvariant())) s += 0.5;
        string tl = title.ToLowerInvariant();
        foreach (var bad in new[] { "cover", "karaoke", "live", "remix", "sped up", "slowed", "reaction", "8d", "nightcore", "instrumental", "lyrics" })
            if (Word(vt, bad) && !Word(tl, bad)) s -= bad == "lyrics" ? 1 : 3;
        return s;
    }

    static bool Word(string text, string w) => System.Text.RegularExpressions.Regex.IsMatch(text, $@"\b{System.Text.RegularExpressions.Regex.Escape(w)}\b");

    static string Base64Url(byte[] b) => Convert.ToBase64String(b).TrimEnd('=').Replace('+', '-').Replace('/', '_');
}
