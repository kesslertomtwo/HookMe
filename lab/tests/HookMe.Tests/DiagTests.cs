using System.IO.Compression;
using System.Text.Json;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;

namespace HookMe.Tests;

public static class DiagTests
{
    [Test] public static void Trace_lines_rotate_by_age_and_size()
    {
        var dir = Tmp.Dir();
        var now = new DateTimeOffset(2026, 12, 1, 12, 0, 0, TimeSpan.Zero);
        var log = new DiagLog(dir) { KeepDays = 5, MaxBytes = 4000, Now = () => now };
        log.Event("a", new { run = "r1", n = 1 });
        var line = JsonDocument.Parse(log.Lines().First()).RootElement;
        Assert.Equal("a", line.GetProperty("ev").GetString());
        Assert.Equal("r1", line.GetProperty("run").GetString());
        for (int d = 1; d <= 8; d++) { now = now.AddDays(1); log.Event("b", new { pad = new string('x', 300) }); }
        var files = log.Files().Select(Path.GetFileName).ToList();
        Assert.True(files.Count <= 6, "old days pruned: " + string.Join(",", files));
        Assert.False(files.Contains("trace-2026-12-01.jsonl"), "first day gone");
        now = now.AddDays(1);
        for (int i = 0; i < 20; i++) log.Event("c", new { pad = new string('y', 400) });
        now = now.AddDays(1);
        log.Event("d", new { });
        Assert.True(log.Files().Sum(f => new FileInfo(f).Length) < 4000 + 9000, "size cap enforced on day change");
    }

    [Test] public static void Browser_reports_are_rate_limited_and_trimmed()
    {
        var log = new DiagLog(Tmp.Dir());
        int ok = Enumerable.Range(0, 200).Count(_ => log.Client("error", new string('z', 900), null, "k", "ua"));
        Assert.Equal(120, ok);
        var e = JsonDocument.Parse(log.Lines().First(l => l.Length > 0)).RootElement;
        Assert.Equal(500, e.GetProperty("msg").GetString()!.Length);
    }

    [Test] public static void Warnings_from_the_app_land_in_the_trace()
    {
        var log = new DiagLog(Tmp.Dir());
        var l = new DiagLoggerProvider(log).CreateLogger("Prefetcher");
        l.LogInformation("chatty");
        l.LogWarning("Prefetch pass failed: {Why}", "timeout");
        var lines = log.Lines().Where(x => x.Length > 0).ToList();
        Assert.Equal(1, lines.Count);
        Assert.True(lines[0].Contains("Prefetch pass failed: timeout"));
    }

    [Test] public static void Report_measures_radio_lock_in_and_whether_predictions_held()
    {
        var lines = new List<string>();
        void E(object o) => lines.Add(JsonSerializer.Serialize(o, DiagLog.Json));
        E(new { t = "2026-12-15T20:00:00Z", ev = "session_start", run = "r1", converge = false, profiles = new[] { new { id = "me" } }, settings = new { algorithm = "taste" } });
        var genres = new[] { "Pop", "Reggae", "Rock", "Reggae", "Reggae", "Reggae", "Jazz", "Reggae", "Reggae", "Pop", "Reggae", "Rap" };
        for (int i = 0; i < genres.Length; i++)
        {
            bool liked = genres[i] == "Reggae" ? i < 3 : i % 2 == 0 && i > 0;
            double p = liked ? 0.7 : 0.3;
            E(new { t = "2026-12-15T20:00:01Z", ev = "pick", run = "r1", i, key = $"k{i}", genres = new[] { genres[i] }, src = "chart:1", mode = i < 4 ? "Probe" : "Focus", p = new[] { p } });
            E(new { t = "2026-12-15T20:00:02Z", ev = "vote", run = "r1", key = $"k{i}", profile = "me", vote = liked ? "Keep" : "NotThis", rt = 1200 + i, picker = "v2" });
        }
        E(new { ev = "feedback", run = "r1", tags = new[] { "Too samey" }, note = "reggae overload" });
        E(new { ev = "log", level = "Warning", cat = "Prefetcher", msg = "Deezer 429" });
        E(new { ev = "client", kind = "stall", ms = 2400.0 });
        lines.Add("not json");
        var rep = DiagReport.Build(lines);
        Assert.True(rep.Contains("1 sessions"), rep);
        Assert.True(rep.Contains("5/8 Reggae"), "after the first like (reggae), 5 of the next 8 were reggae:\n" + rep);
        Assert.True(rep.Contains("58 %"), "radio = 7/12 reggae:\n" + rep);
        Assert.True(rep.Contains("AUC 100 %"), "predictions separated likes perfectly:\n" + rep);
        Assert.True(rep.Contains("Too samey") && rep.Contains("reggae overload"));
        Assert.True(rep.Contains("Deezer 429") && rep.Contains("1 stalls") && rep.Contains("1 unreadable"), rep);
        Assert.Near(0.75, DiagReport.Auc(new[] { (0.9, true), (0.2, false), (0.5, true), (0.6, false) }), 1e-9);
    }

    [Test] public static void Taste_picks_explain_themselves()
    {
        Item I(string k, double x) => new(k, new[] { x, 0, 0, 0 }, new HashSet<int> { 1 }, k, 0.5, null, Lang.Unknown);
        var pool = Enumerable.Range(0, 10).Select(i => T.Track($"t{i}", 1, $"a{i}")).ToList();
        Item Of(Track t) => I(t.Key, int.Parse(t.Key[1..]) / 3.0);
        var gp = new TasteGP(new[] { new TasteGP.Obs(I("seed", 3), 1, 0.05, Mood.Any) }, _ => 0, Mood.Any);
        var trace = new List<PickTrace>();
        var (picks, _) = Acquisition.Pick(pool, 3, new[] { gp, gp }, Of, new(0.0, 0.35, 30, new List<bool>(), 0), trace);
        Assert.Equal(3, trace.Count);
        Assert.Equal(string.Join(",", picks.Select(p => p.Key)), string.Join(",", trace.Select(t => t.Key)));
        Assert.True(trace.All(t => t.PLike!.Count == 2 && t.PLike.All(p => p is >= 0 and <= 1) && t.Sd > 0 && t.Mode == "Probe"));
    }

    [Test] public static async Task A_real_session_exports_a_complete_zip_without_secrets()
    {
        var dir = Tmp.Dir();
        var store = new AppStore(dir);
        var cat = new DemoCatalog("http://demo");
        var http = new HttpClient(new FakeHttp(r => FakeHttp.Bytes(DemoCatalog.Wav(r.RequestUri!.Segments[^1]), "audio/wav")));
        var cache = new ClipCache(store, http, cat, null);
        var disc = new Discovery(cat, store, new Random(9));
        var pf = new Prefetcher(store, disc, cache, NullLogger<Prefetcher>.Instance);
        var log = new DiagLog(dir);
        var ss = new SessionService(store, pf, cache, disc, new PlaylistBuilder(cat, store)) { Diag = log };
        store.Profiles.Add(new Profile { Id = "sam", Name = "Sam", Settings = new Settings { BudgetMinutes = 1, PlaylistLength = 8 } });
        File.WriteAllText(Path.Combine(dir, "youtube-token.bin"), "SECRET-TOKEN");
        File.WriteAllText(Path.Combine(dir, "lan-pin.txt"), "SECRET-PIN");

        var s = ss.Start(new() { "sam" }, Mood.Any);
        var names = (await disc.GenresAsync(CancellationToken.None)).ToDictionary(g => g.Id, g => g.Name);
        var batch = await ss.NextAsync(s.Run.Id, 6, names, CancellationToken.None);
        Assert.True(batch.Count >= 4, "demo catalog serves samples");
        for (int i = 0; i < batch.Count; i++) ss.Vote(s.Run.Id, batch[i].Key, "sam", i % 2 == 0 ? Vote.Keep : Vote.NotThis, 900, new PlayInfo(1.5, "v2"));
        ss.MarkLost(s.Run.Id, batch[^1].Key);
        var run = await ss.FinishAsync(s.Run.Id, names, CancellationToken.None);
        ss.Feedback(run.Id, new[] { "Too samey", " ", "Too samey" }, "  too much of one thing  ");
        Assert.Equal("Too samey", string.Join("|", store.Runs.Single().Feedback!.Tags));
        Assert.Equal("too much of one thing", store.Runs.Single().Feedback!.Note);

        var evs = log.Lines().Where(l => l.Length > 0).Select(l => JsonDocument.Parse(l).RootElement.GetProperty("ev").GetString()).ToList();
        foreach (var ev in new[] { "session_start", "pick", "vote", "lost", "finish", "feedback" }) Assert.True(evs.Contains(ev), "trace has " + ev);
        var pick = log.Lines().Where(l => l.Contains("\"ev\":\"pick\"")).Select(l => JsonDocument.Parse(l).RootElement).First();
        Assert.True(pick.TryGetProperty("mode", out _) && pick.TryGetProperty("genres", out _) && pick.TryGetProperty("title", out _), pick.ToString());

        var bytes = DiagExport.Build(store, log, null, demo: true);
        using var zip = new ZipArchive(new MemoryStream(bytes));
        var entries = zip.Entries.Select(e => e.FullName).ToList();
        foreach (var e in new[] { "README.txt", "report.txt", "summary.json" }) Assert.True(entries.Contains(e), "zip has " + e);
        Assert.True(entries.Any(e => e.StartsWith("logs/trace-")));
        var all = string.Join("\n", zip.Entries.Select(e => new StreamReader(e.Open()).ReadToEnd()));
        Assert.False(all.Contains("SECRET-TOKEN") || all.Contains("SECRET-PIN"), "no secrets in the export");
        var report = new StreamReader(zip.GetEntry("report.txt")!.Open()).ReadToEnd();
        Assert.True(report.Contains("1 sessions") && report.Contains("Too samey"), report);
        var summary = JsonDocument.Parse(new StreamReader(zip.GetEntry("summary.json")!.Open()).ReadToEnd()).RootElement;
        Assert.True(summary.GetProperty("profiles").EnumerateArray().Any(p => p.GetProperty("name").GetString() == "Sam"), "profiles listed");
    }
}
