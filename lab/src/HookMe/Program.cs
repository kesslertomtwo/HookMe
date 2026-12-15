using System.Text.Json;
using HookMe;
using Microsoft.AspNetCore.Http.Json;

// HookMe: judge short samples on gut instinct, get a playlist. Local, single-user (or duo) app.
const int Port = 5178;
var demo = args.Contains("--demo") || Environment.GetEnvironmentVariable("HOOKME_DEMO") == "1";
var lan = args.Contains("--lan") || Environment.GetEnvironmentVariable("HOOKME_LAN") == "1";   // phone on the same Wi-Fi
var dataDir = Environment.GetEnvironmentVariable("HOOKME_DATA")
    ?? AppPaths.DataDir(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), demo);

var builder = WebApplication.CreateBuilder(new WebApplicationOptions { Args = args, ContentRootPath = AppContext.BaseDirectory });
// Default: loopback only, never reachable from the network. Wi-Fi mode: all interfaces, behind the PIN gate.
builder.WebHost.UseUrls(lan ? $"http://0.0.0.0:{Port}" : $"http://127.0.0.1:{Port}");
builder.Services.Configure<JsonOptions>(o =>
{
    o.SerializerOptions.Converters.Add(new System.Text.Json.Serialization.JsonStringEnumConverter());
    o.SerializerOptions.IncludeFields = true;   // playoff pairs are tuples
});

builder.Logging.AddFilter("Microsoft.AspNetCore", LogLevel.Warning);   // no per-request noise in the console
builder.Logging.AddFilter("Microsoft.Hosting.Lifetime", LogLevel.Warning);
var diag = new DiagLog(dataDir);                                          // logs/trace-*.jsonl: what "Export diagnostics" sends
builder.Logging.AddProvider(new DiagLoggerProvider(diag));

var http = new HttpClient { Timeout = TimeSpan.FromSeconds(20) };
http.DefaultRequestHeaders.UserAgent.ParseAdd($"HookMe/{AppInfo.Version} (personal music sampler)");
http.DefaultRequestHeaders.AcceptLanguage.ParseAdd("en-US,en;q=0.9");   // genre names in English, wherever you are
var store = new AppStore(dataDir);
ICatalog catalog = demo ? new DemoCatalog($"http://127.0.0.1:{Port}") : new RegionalCatalog(new DeezerCatalog(http), new AppleCharts(http));
var discovery = new Discovery(catalog, store, new Random());
var cache = new ClipCache(store, http, catalog, demo ? null : new ItunesPreviews(http));
var lastfm = demo ? null : LastFm.FromConfig(http, dataDir);
var signals = new ContextSignals(store, catalog as IPlaylistSource, lastfm);
discovery.Signals = signals;
builder.Services.AddSingleton(store).AddSingleton(catalog).AddSingleton(discovery).AddSingleton(cache)
    .AddSingleton(new PlaylistBuilder(catalog, store))
    .AddSingleton(new YouTubeService(store, http))
    .AddSingleton(signals)
    .AddSingleton(sp => new Prefetcher(store, discovery, cache, sp.GetRequiredService<ILogger<Prefetcher>>()) { Signals = signals })
    .AddHostedService(sp => sp.GetRequiredService<Prefetcher>())
    .AddSingleton(sp => new CalibrationService(store, catalog as IPlaylistSearch, cache, sp.GetRequiredService<Prefetcher>()))
    .AddSingleton(diag)
    .AddSingleton(sp => new SessionService(sp.GetRequiredService<AppStore>(), sp.GetRequiredService<Prefetcher>(), sp.GetRequiredService<ClipCache>(),
        sp.GetRequiredService<Discovery>(), sp.GetRequiredService<PlaylistBuilder>()) { Diag = diag });

var app = builder.Build();
diag.Event("app_start", new { app = AppInfo.Version, demo, lan, os = System.Runtime.InteropServices.RuntimeInformation.OSDescription, dotnet = Environment.Version.ToString() });
LanGate? gate = lan ? new LanGate(dataDir) : null;
if (!demo && Maintenance.PurgeIpCharts(store, cache) is > 0 and var purged)
    app.Logger.LogInformation("Region upgrade: removed {Count} unjudged tracks from connection-country charts", purged);
app.Use(async (ctx, next) =>
{
    try { await next(); }
    catch (Exception ex) when (ex is ArgumentException or KeyNotFoundException or InvalidOperationException or HttpRequestException)
    {
        ctx.Response.StatusCode = ex is KeyNotFoundException ? 404 : ex is HttpRequestException ? 502 : 400;
        diag.Event("api_error", new { path = ctx.Request.Path.Value, status = ctx.Response.StatusCode, msg = ex.Message });
        await ctx.Response.WriteAsJsonAsync(new { error = ex.Message });
    }
});
if (gate != null) app.Use((ctx, next) => gate.InvokeAsync(ctx, () => next()));
app.UseDefaultFiles();
app.UseStaticFiles();

async Task<Dictionary<int, string>> GenreNames(CancellationToken ct) =>
    (await discovery.GenresAsync(ct)).ToDictionary(g => g.Id, g => g.Name);

app.MapGet("/api/state", (HttpContext ctx, Prefetcher pf, YouTubeService yt) =>
{
    var (count, bytes) = cache.Stats();
    return new
    {
        demo, dataDir, local = LanGate.IsLocal(ctx),
        profiles = store.Locked(() => store.Profiles.ToList()),
        hookFinder = store.Locked(() => store.Profiles.ToDictionary(p => p.Id, p => new
        {
            weights = store.Model(p.Id).Hook.Weights,
            stats = store.Model(p.Id).Hook.Stats.ToDictionary(kv => kv.Key, kv => new { kv.Value.Samples, kv.Value.Positives, kv.Value.Hooked, score = Math.Round(kv.Value.Score, 3) }),
        })),
        cache = new { clips = count, mb = Math.Round(bytes / 1048576.0, 1), ready = pf.ReadyTracks().Count, target = pf.Target(), status = pf.Status, error = pf.LastError ?? catalog.LastWarning },
        languages = Lang.Known.Select(l => new { code = l.code, name = l.name }),
        signals = new { playlists = catalog is IPlaylistSource, lastfm = lastfm != null, artists = store.Locked(() => store.ArtistContext.Count) },
        youtube = new { hasClient = yt.HasClient, connected = yt.Connected, quotaLeft = yt.QuotaLeft(), clientPath = yt.ClientPath, encrypted = SecretStore.Encrypted },
    };
});

app.MapGet("/api/genres", async (CancellationToken ct) => await discovery.GenresAsync(ct));

app.MapPost("/api/profiles", (NewProfile req) =>
{
    var name = (req.Name ?? "").Trim();
    if (name.Length is 0 or > 40) throw new ArgumentException("Name must be 1–40 characters");
    var p = new Profile { Id = Guid.NewGuid().ToString("n")[..8], Name = name };
    store.Locked(() => store.Profiles.Add(p));
    store.SaveAll();
    return p;
});

app.MapPut("/api/profiles/{id}/settings", (string id, Settings s, Prefetcher pf) =>
{
    s.SampleSeconds = Math.Clamp(s.SampleSeconds, 2, 10);
    s.BudgetMinutes = Math.Clamp(s.BudgetMinutes, 1, 20);
    s.PlaylistLength = Math.Clamp(s.PlaylistLength, 5, 100);
    s.Adventure = Math.Clamp(s.Adventure, 0, 1); s.Popularity = Math.Clamp(s.Popularity, 0, 1); s.Range = Math.Clamp(s.Range, 0, 1);
    s.CacheCapMb = Math.Clamp(s.CacheCapMb, 50, 5000);
    s.LovedGenres.RemoveAll(s.HatedGenres.Contains);
    s.Country = s.Country is { Length: 2 } c && c.All(char.IsAsciiLetter) ? c.ToUpperInvariant() : "US";
    s.Languages = s.Languages.Where(l => Lang.Known.Any(k => k.code == l)).Distinct().ToList();
    var regionChanged = store.Profile(id).Settings.Country != s.Country;
    var p = store.Profile(id);
    store.Locked(() => p.Settings = s);
    store.SaveAll();
    pf.Kick();   // restock: new language/genre rules evict clips that no longer qualify
    if (regionChanged) app.Logger.LogInformation("Music region set to {Country}", s.Country);
    return p;
});

app.MapPost("/api/session", (StartReq req, SessionService ss) =>
{
    var s = ss.Start(req.ProfileIds, req.Mood, req.Converge);
    var primary = store.Profile(req.ProfileIds[0]);
    return new
    {
        id = s.Run.Id, planned = s.Planned, sampleSeconds = primary.Settings.SampleSeconds,
        hookWeights = store.Locked(() => new Dictionary<string, double>(store.Model(primary.Id).Hook.Weights)),
        compareHookFinders = primary.Settings.CompareHookFinders,
        joinCode = s.JoinCode,
    };
});

app.MapGet("/api/session/{id}/next", async (string id, int? count, SessionService ss, CancellationToken ct) =>
    await ss.NextAsync(id, Math.Clamp(count ?? 4, 1, 10), await GenreNames(ct), ct));

app.MapPost("/api/session/{id}/vote", (string id, VoteReq v, SessionService ss) =>
{
    var features = v.Features?.Where(kv => HookTuning.Names.Contains(kv.Key)).ToDictionary(kv => kv.Key, kv => Math.Clamp(kv.Value, 0, 1));
    var picker = v.Picker is "v1" or "v2" or "crowd" or "cached" ? v.Picker : null;
    ss.Vote(id, v.Key, v.ProfileId, v.Vote, Math.Clamp(v.ReactionMs, 0, 60000),
        new PlayInfo(v.Offset is double o && o >= 0 && o < 60 ? o : null, picker, features, Math.Clamp(v.Replays, 0, 20)));
    return Results.NoContent();
});

// Converge mode: the partner's phone joins, follows what the host plays, and votes for itself.
app.MapPost("/api/join", (JoinReq r, SessionService ss) =>
{
    var s = ss.Join((r.Code ?? "").Trim(), r.ProfileId);
    var p = store.Profile(r.ProfileId);
    return new { id = s.Run.Id, profileId = p.Id, sampleSeconds = store.Profile(s.ProfileIds[0]).Settings.SampleSeconds };
});
app.MapPost("/api/session/{id}/now", (string id, OffsetReq r, SessionService ss) => { ss.SetNow(id, r.Key, r.Offset); return Results.NoContent(); });
app.MapGet("/api/session/{id}/now", (string id, SessionService ss) => ss.Now(id));

app.MapPost("/api/session/{id}/lost", (string id, OffsetReq r, SessionService ss) => { ss.MarkLost(id, r.Key); return Results.NoContent(); });

// Sound fingerprints: the browser analyses cached clips while idle and posts 28 numbers per song.
app.MapGet("/api/analysis/todo", (int? count, Prefetcher pf) =>
    pf.AnalysisTodo(Math.Clamp(count ?? 4, 1, 20)).Select(t => new { key = t.Key, clipUrl = "/clips/" + Uri.EscapeDataString(t.Key) }));
int analysisPosts = 0;
app.MapPost("/api/analysis", (AnalysisReq r) =>
{
    if (r.Version != AudioDescriptor.Version) return Results.Conflict(new { error = $"Fingerprint version {r.Version} != {AudioDescriptor.Version}; reload the page" });
    if (r.Vector == null || !store.SetAudio(r.Key, r.Vector)) return Results.BadRequest(new { error = "Bad fingerprint" });
    if (Interlocked.Increment(ref analysisPosts) % 25 == 0) store.SaveAll();
    return Results.NoContent();
});

// Fingerprint check against real playlists (runs ~10 minutes while the page stays open).
app.MapPost("/api/calibration/start", (CalibrationService cal, IHostApplicationLifetime life) =>
{
    if (!cal.Running) _ = Task.Run(() => cal.RunAsync(life.ApplicationStopping));
    return Results.Accepted();
});
app.MapGet("/api/calibration", (CalibrationService cal) => new { cal.Running, cal.Status, cal.Done, cal.Total, result = cal.Result });

app.MapPost("/api/clip-offset", (OffsetReq r) => { cache.SetOffset(r.Key, r.Offset); return Results.NoContent(); });

app.MapPost("/api/session/{id}/playoff", async (string id, SessionService ss, CancellationToken ct) =>
{
    var names = await GenreNames(ct);
    return ss.Playoff(id).Select(p => new { a = Dto(p.a, names), b = Dto(p.b, names) });
});

app.MapPost("/api/session/{id}/duel", (string id, DuelReq d, SessionService ss) => { ss.Duel(id, d.Winner, d.Loser); return Results.NoContent(); });

app.MapPost("/api/session/{id}/finish", async (string id, SessionService ss, CancellationToken ct) =>
    RunView(await ss.FinishAsync(id, await GenreNames(ct), ct)));

app.MapGet("/api/runs", () => store.Locked(() => store.Runs.OrderByDescending(r => r.StartedAt).Take(50)
    .Select(r => new { r.Id, r.StartedAt, r.Mood, votes = r.Votes.Count, tracks = r.Playlist.Count, r.YouTubePlaylistUrl, r.ProfileIds }).ToList()));

app.MapGet("/api/runs/{id}", (string id) => RunView(FindRun(id)));

app.MapGet("/api/runs/{id}/amazon.csv", async (string id, CancellationToken ct) =>
{
    var run = FindRun(id);
    // ISRCs make the Amazon import exact; fetch the missing ones once and keep them.
    for (int i = 0; i < run.Playlist.Count; i++)
    {
        var t = run.Playlist[i].Track;
        if (t.Isrc != null) continue;
        try { if (await catalog.RefreshAsync(t, ct) is { } fresh) run.Playlist[i] = run.Playlist[i] with { Track = fresh }; }
        catch (HttpRequestException) { }
    }
    store.SaveAll();
    return Results.File(System.Text.Encoding.UTF8.GetPreamble().Concat(System.Text.Encoding.UTF8.GetBytes(Exports.AmazonCsv(run.Playlist))).ToArray(),
        "text/csv", $"HookMe {run.StartedAt:yyyy-MM-dd HHmm}.csv");
});

app.MapGet("/api/runs/{id}/youtube/estimate", (string id, YouTubeService yt) =>
    new { cost = yt.EstimateCost(FindRun(id).Playlist), left = yt.QuotaLeft() });

app.MapPost("/api/runs/{id}/feedback", (string id, FeedbackReq req, SessionService ss) =>
    RunView(ss.Feedback(id, req.Tags ?? new(), req.Note)));
// Browser errors and audio stalls. Rate-limited in DiagLog.
app.MapPost("/api/clientlog", (ClientLogReq req, HttpContext ctx) =>
{
    diag.Client(req.Kind ?? "error", req.Msg, req.Ms, req.Key, ctx.Request.Headers.UserAgent.ToString());
    return Results.NoContent();
});
app.MapGet("/api/diagnostics/report", () => Results.Text(DiagReport.Build(diag.Lines()), "text/plain; charset=utf-8"));
app.MapGet("/api/diagnostics.zip", (CalibrationService cal) =>
    Results.File(DiagExport.Build(store, diag, cal.Result, demo), "application/zip", $"hookme-diagnostics-{DateTime.Now:yyyy-MM-dd-HHmm}.zip"));

app.MapPost("/api/runs/{id}/youtube", async (string id, YtReq req, YouTubeService yt, CancellationToken ct) =>
{
    var run = FindRun(id);
    var title = string.IsNullOrWhiteSpace(req.Title) ? $"HookMe {run.StartedAt.ToLocalTime():MMM d}" : req.Title.Trim()[..Math.Min(req.Title.Trim().Length, 150)];
    var result = await yt.ExportAsync(run, title, ct);
    run.YouTubePlaylistUrl = result.PlaylistUrl;
    store.SaveAll();
    return result;
});

// Google's desktop sign-in returns to 127.0.0.1, which only exists on the PC: connect from there once.
app.MapGet("/auth/youtube", (HttpContext ctx, YouTubeService yt) => LanGate.IsLocal(ctx)
    ? Results.Redirect(yt.BeginAuth($"http://127.0.0.1:{Port}/auth/youtube/callback"))
    : Results.Content("Connect YouTube from the PC (once). After that, exporting works from your phone too.", "text/plain"));
app.MapGet("/auth/youtube/callback", async (string? code, string? state, string? error, YouTubeService yt, CancellationToken ct) =>
{
    if (error != null || code == null || state == null) return Results.Redirect("/#yt-error");
    await yt.CompleteAuthAsync(code, state, ct);
    return Results.Redirect("/#yt-connected");
});
app.MapPost("/api/youtube/disconnect", (YouTubeService yt) => { yt.Disconnect(); return Results.NoContent(); });

app.MapGet("/clips/{key}", (string key) =>
{
    var path = cache.PathFor(key);
    if (path == null) return Results.NotFound();
    var type = Path.GetExtension(path) switch { ".m4a" => "audio/mp4", ".wav" => "audio/wav", _ => "audio/mpeg" };
    return Results.File(path, type, enableRangeProcessing: true);
});

if (demo) app.MapGet("/demo-audio/{file}", (string file) => Results.File(DemoCatalog.Wav(file.Replace(".wav", "")), "audio/wav"));

app.Lifetime.ApplicationStopping.Register(store.SaveAll);
app.Logger.LogInformation("HookMe on http://127.0.0.1:{Port} (data: {Dir}{Demo})", Port, dataDir, demo ? ", DEMO catalog" : "");
if (gate != null)
{
    var old = Console.ForegroundColor;
    Console.ForegroundColor = ConsoleColor.Yellow;
    Console.WriteLine();
    Console.WriteLine("  Wi-Fi mode: on your phone (same Wi-Fi), open one of:");
    foreach (var ip in LanGate.LanAddresses()) Console.WriteLine($"     http://{ip}:{Port}");
    Console.WriteLine($"  PIN: {gate.Pin}   (asked once per phone)");
    Console.WriteLine("  If Windows Firewall asks, allow HookMe on Private networks.");
    Console.WriteLine();
    Console.ForegroundColor = old;
}
app.Run();

RunRecord FindRun(string id) => store.Locked(() => store.Runs.FirstOrDefault(r => r.Id == id)) ?? throw new KeyNotFoundException("Run not found");

object RunView(RunRecord r) => new
{
    r.Id, r.StartedAt, r.Mood, r.ProfileIds, r.YouTubePlaylistUrl, votes = r.Votes.Count, r.Feedback,
    names = store.Locked(() => r.ProfileIds.Select(id => store.Profiles.FirstOrDefault(p => p.Id == id)?.Name ?? id).ToList()),
    match = r.ProfileIds.Count == 2 ? store.Locked(() =>
    {
        var hist = store.Pairs.GetValueOrDefault(Convergence.PairKey(r.ProfileIds[0], r.ProfileIds[1])) ?? new();
        int i = hist.FindIndex(pp => pp.RunId == r.Id);
        return i < 0 ? null : new { hist[i].Compatibility, hist[i].BothLiked, hist[i].Samples, previous = i > 0 ? hist[i - 1].Compatibility : (int?)null, sessions = i + 1, first = hist[0].Compatibility };
    }) : null,
    playlist = r.Playlist.Select(p => new
    {
        p.Track.Key, p.Track.Title, p.Track.Artist, p.Track.Album, p.Score, p.Why,
        amazon = Exports.AmazonSearchUrl(p.Track), youtube = Exports.YouTubeSearchUrl(p.Track),
    }),
};

SampleDto Dto(Track t, Dictionary<int, string> names) =>
    new(t.Key, "/clips/" + Uri.EscapeDataString(t.Key), store.Locked(() => store.Clips.GetValueOrDefault(t.Key)?.BestOffsetSec),
        t.Title, t.Artist, t.Genres.Select(g => names.GetValueOrDefault(g, "")).Where(n => n != "").ToList());

record NewProfile(string? Name);
record StartReq(List<string> ProfileIds, Mood Mood, bool Converge = false);
record JoinReq(string? Code, string ProfileId);
record AnalysisReq(string Key, int Version, float[]? Vector);
record VoteReq(string Key, string ProfileId, Vote Vote, int ReactionMs, double? Offset = null, string? Picker = null, Dictionary<string, double>? Features = null, int Replays = 0);
record OffsetReq(string Key, double Offset);
record DuelReq(string Winner, string Loser);
record YtReq(string? Title);
record FeedbackReq(List<string>? Tags, string? Note);
record ClientLogReq(string? Kind, string? Msg, double? Ms, string? Key);
