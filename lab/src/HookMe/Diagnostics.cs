using System.IO.Compression;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;

namespace HookMe;

public static class AppInfo
{
    public const string Version = "0.9";
}

/// <summary>Why one sample was chosen: the selection mode and what the model expected (null for classic/crowd picks).</summary>
public sealed record PickTrace(string Key, string Mode, double? Mu = null, double? Sd = null, IReadOnlyList<double>? PLike = null,
    double? Score = null, bool Capped = false, int GenreRepeats = 0);

/// <summary>What the listener said about a finished run.</summary>
public sealed record RunFeedback(List<string> Tags, string? Note, DateTimeOffset At);

/// <summary>
/// Diagnostics trail: one JSON object per line in logs/trace-YYYY-MM-DD.jsonl. Session events (start, pick, vote, lost,
/// finish, feedback), app warnings/errors and browser errors/stalls all land here, so one export tells the whole story.
/// Never throws: logging must not break a session. Contains song names, votes and profile names; never tokens, keys or the PIN.
/// </summary>
public sealed class DiagLog
{
    public static readonly JsonSerializerOptions Json = new()
    {
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        Converters = { new JsonStringEnumConverter() },
    };
    readonly object _lock = new();
    string? _day;
    int _clientHour = -1, _clientCount;

    public string Dir { get; }
    public int KeepDays { get; init; } = 30;
    public long MaxBytes { get; init; } = 20L * 1024 * 1024;
    public Func<DateTimeOffset> Now { get; init; } = () => DateTimeOffset.UtcNow;

    public DiagLog(string dataDir)
    {
        Dir = Path.Combine(dataDir, "logs");
        try { Directory.CreateDirectory(Dir); } catch { }
    }

    public void Event(string ev, object data)
    {
        try
        {
            var now = Now();
            var o = new JsonObject { ["t"] = now.ToString("o"), ["ev"] = ev };
            if (JsonSerializer.SerializeToNode(data, data.GetType(), Json) is JsonObject d)
                foreach (var (k, v) in d.ToList()) { d.Remove(k); o[k] = v; }
            var line = o.ToJsonString(Json) + "\n";
            lock (_lock)
            {
                var day = now.ToString("yyyy-MM-dd");
                if (day != _day) { _day = day; Prune(); }
                File.AppendAllText(Path.Combine(Dir, $"trace-{day}.jsonl"), line);
            }
        }
        catch { }
    }

    /// <summary>Browser-reported errors and stalls, at most 120 an hour so a broken loop can't fill the disk.</summary>
    public bool Client(string kind, string? msg, double? ms, string? key, string? ua)
    {
        lock (_lock)
        {
            int hour = Now().Hour;
            if (hour != _clientHour) { _clientHour = hour; _clientCount = 0; }
            if (++_clientCount > 120) return false;
        }
        Event("client", new { kind = Trim(kind, 20), msg = Trim(msg, 500), ms, key = Trim(key, 120), ua = Trim(ua, 200) });
        return true;
    }

    static string? Trim(string? s, int n) => s == null ? null : s.Length <= n ? s : s[..n];

    public IEnumerable<string> Files() =>
        Directory.Exists(Dir) ? Directory.GetFiles(Dir, "trace-*.jsonl").OrderBy(f => f) : Enumerable.Empty<string>();

    public string Read(string file) { lock (_lock) return File.ReadAllText(file); }

    public IEnumerable<string> Lines() => Files().SelectMany(f =>
    {
        try { return Read(f).Split('\n'); } catch { return Array.Empty<string>(); }
    });

    void Prune()
    {
        var files = Files().Select(f => new FileInfo(f)).ToList();
        var cutoff = Now().AddDays(-KeepDays).ToString("yyyy-MM-dd");
        foreach (var f in files.Where(f => string.CompareOrdinal(f.Name[6..16], cutoff) < 0).ToList()) { f.Delete(); files.Remove(f); }
        long total = files.Sum(f => f.Length);
        foreach (var f in files) { if (total <= MaxBytes) break; total -= f.Length; f.Delete(); }
    }
}

/// <summary>Sends app warnings and errors (Prefetcher, catalog, unhandled) into the trace.</summary>
public sealed class DiagLoggerProvider(DiagLog log) : ILoggerProvider
{
    public ILogger CreateLogger(string category) => new L(log, category);
    public void Dispose() { }

    sealed class L(DiagLog log, string category) : ILogger
    {
        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
        public bool IsEnabled(LogLevel level) => level >= LogLevel.Warning;
        public void Log<TState>(LogLevel level, EventId id, TState state, Exception? ex, Func<TState, Exception?, string> fmt)
        {
            if (!IsEnabled(level)) return;
            log.Event("log", new { level = level.ToString(), cat = category, msg = fmt(state, ex), ex = ex?.ToString() is { } e ? e[..Math.Min(e.Length, 2000)] : null });
        }
    }
}

/// <summary>Reads a trace and answers "what happened and was the model right?" Used by the export and by the test runner (--diag).</summary>
public static class DiagReport
{
    sealed class Run
    {
        public string Id = "";
        public JsonElement? Start, Finish, Feedback;
        public List<JsonElement> Picks = new(), Votes = new(), Lost = new();
    }

    static string? S(JsonElement e, string p) => e.ValueKind == JsonValueKind.Object && e.TryGetProperty(p, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;
    static double? D(JsonElement e, string p) => e.ValueKind == JsonValueKind.Object && e.TryGetProperty(p, out var v) && v.ValueKind == JsonValueKind.Number ? v.GetDouble() : null;
    static bool Positive(string? vote) => vote is "Love" or "Keep" or "Hooked";

    public static string Build(IEnumerable<string> lines)
    {
        var runs = new Dictionary<string, Run>();
        var logs = new List<JsonElement>(); var client = new List<JsonElement>();
        int bad = 0;
        foreach (var line in lines)
        {
            if (string.IsNullOrWhiteSpace(line)) continue;
            JsonElement e;
            try { e = JsonDocument.Parse(line).RootElement; } catch { bad++; continue; }
            var ev = S(e, "ev");
            if (ev == "log") { logs.Add(e); continue; }
            if (ev == "client") { client.Add(e); continue; }
            var id = S(e, "run");
            if (id == null) continue;
            var r = runs.TryGetValue(id, out var x) ? x : runs[id] = new Run { Id = id };
            switch (ev)
            {
                case "session_start": r.Start = e; break;
                case "pick": r.Picks.Add(e); break;
                case "vote": r.Votes.Add(e); break;
                case "lost": r.Lost.Add(e); break;
                case "finish": r.Finish = e; break;
                case "feedback": r.Feedback = e; break;
            }
        }

        var sb = new StringBuilder();
        sb.AppendLine($"HookMe diagnostics report · {runs.Count} sessions · {logs.Count} warnings/errors · {client.Count} browser events" + (bad > 0 ? $" · {bad} unreadable lines" : ""));
        sb.AppendLine();
        var calib = new List<(double p, bool pos)>();
        var byMode = new Dictionary<string, (int n, int pos)>();
        var bySource = new Dictionary<string, (int n, int pos)>();
        var byPicker = new Dictionary<string, (int n, int pos)>();
        var tags = new Dictionary<string, int>();

        sb.AppendLine("SESSIONS (newest last)");
        sb.AppendLine("start             mode      algo     samples  liked  radio  after-1st-like  capped  lost  med.rt  hooked  feedback");
        foreach (var r in runs.Values.OrderBy(r => r.Picks.Count > 0 ? S(r.Picks[0], "t") : S(r.Start ?? default, "t")))
        {
            var st = r.Start;
            var profiles = st is { } s0 && s0.TryGetProperty("profiles", out var pr) ? pr.EnumerateArray().Select(p => S(p, "id") ?? "").ToList() : new List<string>();
            var picks = r.Picks.OrderBy(p => D(p, "i") ?? 0).ToList();
            var pickByKey = picks.GroupBy(p => S(p, "key") ?? "").ToDictionary(g => g.Key, g => g.First());
            var genres = picks.Select(p => p.TryGetProperty("genres", out var g) && g.GetArrayLength() > 0 ? g[0].GetString() ?? "?" : "?").ToList();
            var first16 = genres.Take(16).ToList();
            double radio = first16.Count == 0 ? 0 : first16.GroupBy(g => g).Max(g => g.Count()) / (double)first16.Count;
            // The user's complaint, measured directly: after the first like, how much of the next 8 shares its genre?
            string afterFirst = "–";
            var firstPos = r.Votes.FirstOrDefault(v => Positive(S(v, "vote")));
            if (firstPos.ValueKind != JsonValueKind.Undefined && pickByKey.TryGetValue(S(firstPos, "key") ?? "", out var fp))
            {
                int idx = picks.IndexOf(fp);
                var g0 = genres[idx];
                var next = genres.Skip(idx + 1).Take(8).ToList();
                if (next.Count > 0) afterFirst = $"{next.Count(g => g == g0)}/{next.Count} {Short(g0, 9)}";
            }
            int liked = r.Votes.Count(v => Positive(S(v, "vote")));
            var rts = r.Votes.Where(v => S(v, "vote") != "Skip").Select(v => D(v, "rt") ?? 0).Where(x => x > 0).OrderBy(x => x).ToList();
            string fb = "";
            if (r.Feedback is { } f)
            {
                var ts = f.TryGetProperty("tags", out var t) ? t.EnumerateArray().Select(x => x.GetString() ?? "").ToList() : new();
                foreach (var tg in ts) tags[tg] = tags.GetValueOrDefault(tg) + 1;
                fb = string.Join(",", ts) + (S(f, "note") is { Length: > 0 } n ? $" \"{Short(n, 60)}\"" : "");
            }
            string start = S(st ?? (picks.Count > 0 ? picks[0] : default), "t") is { } tt ? tt[..Math.Min(16, tt.Length)].Replace('T', ' ') : "?";
            string mode = st is { } s1 ? (profiles.Count == 2 || (s1.TryGetProperty("converge", out var c) && c.ValueKind == JsonValueKind.True) ? "duo" : "solo") : "?";
            string algo = st is { } s2 && s2.TryGetProperty("settings", out var se) ? S(se, "algorithm") ?? "?" : "?";
            sb.AppendLine($"{start,-17} {mode,-9} {algo,-8} {picks.Count,7}  {Pct(liked, r.Votes.Count(v => S(v, "vote") != "Skip")),5}  {radio,5:P0}  {afterFirst,-14}  {picks.Count(p => p.TryGetProperty("capped", out var cp) && cp.ValueKind == JsonValueKind.True),6}  {r.Lost.Count,4}  {(rts.Count > 0 ? $"{rts[rts.Count / 2] / 1000:0.0}s" : "–"),6}  {r.Votes.Count(v => S(v, "vote") == "Hooked"),6}  {fb}");

            foreach (var v in r.Votes)
            {
                var vote = S(v, "vote");
                if (vote == "Skip") continue;
                bool pos = Positive(vote);
                if (!pickByKey.TryGetValue(S(v, "key") ?? "", out var pk)) continue;
                Bump(byMode, S(pk, "mode") ?? "?", pos);
                Bump(bySource, Short(S(pk, "src") ?? "?", 24), pos);
                if (S(v, "picker") is { } pkr) Bump(byPicker, pkr, pos);
                int who = profiles.IndexOf(S(v, "profile") ?? "");
                if (pk.TryGetProperty("p", out var pl) && pl.ValueKind == JsonValueKind.Array && who >= 0 && who < pl.GetArrayLength())
                    calib.Add((pl[who].GetDouble(), pos));
            }
        }

        sb.AppendLine();
        sb.AppendLine("WAS THE MODEL RIGHT?  (predicted chance you'd like a sample vs what you did)");
        if (calib.Count < 10) sb.AppendLine($"  only {calib.Count} judged taste-map samples so far; need 10+");
        else
        {
            double brier = calib.Average(c => (c.p - (c.pos ? 1 : 0)) * (c.p - (c.pos ? 1 : 0)));
            sb.AppendLine($"  {calib.Count} samples · AUC {Auc(calib):P0} (50 % = guessing) · Brier {brier:0.000} (lower is better; {calib.Average(c => c.pos ? 1.0 : 0):P0} base rate)");
            foreach (var (lo, hi) in new[] { (0.0, 0.2), (0.2, 0.4), (0.4, 0.6), (0.6, 0.8), (0.8, 1.01) })
            {
                var b = calib.Where(c => c.p >= lo && c.p < hi).ToList();
                if (b.Count > 0) sb.AppendLine($"  predicted {lo:P0}–{Math.Min(hi, 1):P0}: liked {b.Count(c => c.pos),3}/{b.Count,-3} = {b.Count(c => c.pos) / (double)b.Count:P0}");
            }
        }
        Table(sb, "LIKE RATE BY HOW THE SAMPLE WAS CHOSEN", byMode);
        Table(sb, "LIKE RATE BY SOURCE", bySource);
        Table(sb, "LIKE RATE BY HOOK FINDER (which part of the song played)", byPicker);
        if (tags.Count > 0) { sb.AppendLine(); sb.AppendLine("FEEDBACK TAGS"); foreach (var (k, n) in tags.OrderByDescending(x => x.Value)) sb.AppendLine($"  {n,3} × {k}"); }

        var stalls = client.Where(c => S(c, "kind") == "stall").Select(c => D(c, "ms") ?? 0).OrderBy(x => x).ToList();
        if (stalls.Count > 0) { sb.AppendLine(); sb.AppendLine($"WAITING FOR AUDIO: {stalls.Count} stalls, median {stalls[stalls.Count / 2] / 1000:0.0}s, worst {stalls[^1] / 1000:0.0}s"); }
        var problems = logs.Select(l => $"{S(l, "level")} {Short(S(l, "cat") ?? "", 30)}: {Short(S(l, "msg") ?? "", 110)}")
            .Concat(client.Where(c => S(c, "kind") == "error").Select(c => $"Browser: {Short(S(c, "msg") ?? "", 120)}"))
            .GroupBy(x => x).OrderByDescending(g => g.Count()).Take(12).ToList();
        if (problems.Count > 0) { sb.AppendLine(); sb.AppendLine("MOST COMMON PROBLEMS"); foreach (var g in problems) sb.AppendLine($"  {g.Count(),3} × {g.Key}"); }
        return sb.ToString();
    }

    static void Bump(Dictionary<string, (int n, int pos)> d, string k, bool pos) { var (n, p) = d.GetValueOrDefault(k); d[k] = (n + 1, p + (pos ? 1 : 0)); }
    static void Table(StringBuilder sb, string title, Dictionary<string, (int n, int pos)> d)
    {
        if (d.Count == 0) return;
        sb.AppendLine(); sb.AppendLine(title);
        foreach (var (k, (n, p)) in d.OrderByDescending(x => x.Value.n)) sb.AppendLine($"  {k,-26} {p,4}/{n,-4} = {Pct(p, n)}");
    }
    static string Pct(int a, int b) => b == 0 ? "–" : $"{Math.Round(100.0 * a / b)} %";
    static string Short(string s, int n) => s.Length <= n ? s : s[..(n - 1)] + "…";

    /// <summary>Exact Mann–Whitney AUC (ties count half).</summary>
    public static double Auc(IReadOnlyList<(double p, bool pos)> x)
    {
        var pos = x.Where(c => c.pos).Select(c => c.p).ToList(); var neg = x.Where(c => !c.pos).Select(c => c.p).ToList();
        if (pos.Count == 0 || neg.Count == 0) return 0.5;
        double w = 0;
        foreach (var a in pos) foreach (var b in neg) w += a > b ? 1 : a == b ? 0.5 : 0;
        return w / (pos.Count * (double)neg.Count);
    }
}

/// <summary>The one file to send back: report, summary of settings/models, the raw trace. No tokens, keys, PIN or audio.</summary>
public static class DiagExport
{
    public static byte[] Build(AppStore store, DiagLog log, object? calibration, bool demo)
    {
        var lines = log.Lines().ToList();
        var summary = store.Locked(() => new
        {
            app = AppInfo.Version, demo, at = DateTimeOffset.UtcNow,
            os = System.Runtime.InteropServices.RuntimeInformation.OSDescription,
            dotnet = Environment.Version.ToString(),
            profiles = store.Profiles.Select(p =>
            {
                var m = store.Model(p.Id);
                return new
                {
                    p.Id, p.Name, p.Runs, p.AvgDecisionMs, p.Settings,
                    seen = m.Seen.Count, loved = m.Loved.Count, kept = m.Kept.Count, rejected = m.Rejected.Count, hooked = m.HookedTracks.Count,
                    topArtists = m.TopArtists(Mood.Any, 10).Select(a => new { artist = m.ArtistNames.GetValueOrDefault(a.artistKey, a.artistKey), a.mean, a.evidence }),
                };
            }).ToList(),
            tracks = store.Tracks.Count,
            tracksBySource = store.Tracks.Values.GroupBy(t => (t.Source.Length > 0 ? t.Source : "?").Split(':')[0]).ToDictionary(g => g.Key, g => g.Count()),
            withFingerprint = store.Tracks.Values.Count(t => t.Audio != null && t.AudioVersion == AudioDescriptor.Version),
            clips = store.Clips.Count,
            audioWeights = store.AudioWeights,
            calibration,
            runs = store.Runs.OrderByDescending(r => r.StartedAt).Take(30).Select(r => new
            {
                r.Id, r.StartedAt, r.FinishedAt, r.Mood, profiles = r.ProfileIds.Count, votes = r.Votes.Count, playlist = r.Playlist.Count, r.Feedback,
            }).ToList(),
        });
        using var ms = new MemoryStream();
        using (var zip = new ZipArchive(ms, ZipArchiveMode.Create, leaveOpen: true))
        {
            Add(zip, "README.txt",
                "HookMe diagnostics. Send this whole zip back to improve the app.\n\n" +
                "report.txt   human-readable summary: sessions, whether the model's predictions held, like rates, problems\n" +
                "summary.json settings, profile stats, catalog and calibration state\n" +
                "logs/        raw event trace (one JSON object per line): every sample picked and why, every vote, warnings, browser errors\n\n" +
                "Contains: song titles/artists, your votes and reaction times, profile names, settings.\n" +
                "Never contains: YouTube sign-in, client secret, Last.fm key, Wi-Fi PIN, or any audio.\n");
            Add(zip, "report.txt", DiagReport.Build(lines));
            Add(zip, "summary.json", JsonSerializer.Serialize(summary, new JsonSerializerOptions(DiagLog.Json) { WriteIndented = true }));
            foreach (var f in log.Files())
            {
                try { Add(zip, "logs/" + Path.GetFileName(f), log.Read(f)); } catch { }
            }
        }
        return ms.ToArray();
    }

    static void Add(ZipArchive zip, string name, string text)
    {
        using var w = new StreamWriter(zip.CreateEntry(name, CompressionLevel.Optimal).Open(), new UTF8Encoding(false));
        w.Write(text);
    }
}
