namespace HookMe;

/// <summary>
/// Out-of-sample check of the sound fingerprint against real human curation. Songs that people put in the same
/// public playlist should have closer fingerprints than random pairs, if the fingerprint captures taste at all.
/// Measured as AUC: the chance a same-playlist pair (different artists, so it isn't just "same band") is closer than
/// a cross-playlist pair. 50% = no signal. Then:
///   • which of the 28 numbers separate playlists (Fisher ratio) → per-dimension weights,
///   • weights are learned on half the playlists and scored on the other half (held out), so the result is honest,
///   • the held-out AUC sets how much the taste map trusts sound before it knows a listener.
/// </summary>
public sealed class CalibrationResult
{
    public DateTimeOffset At { get; set; }
    public int Playlists { get; set; }
    public int Tracks { get; set; }
    public double AucRaw { get; set; }          // unweighted fingerprint
    public double AucWeighted { get; set; }     // weights learned on other playlists (held out)
    public double AucGenre { get; set; }        // baseline: shared genre label
    public double AudioTrust { get; set; }      // → TasteGP default sound weight
    public double[] Weights { get; set; } = Array.Empty<double>();
    public List<string> Telling { get; set; } = new();   // most informative fingerprint parts
}

public static class CalibrationMath
{
    public static readonly string[] Names =
    {
        "timbre 1", "timbre 2", "timbre 3", "timbre 4", "timbre 5", "timbre 6", "timbre 7", "timbre 8", "timbre 9", "timbre 10", "timbre 11", "timbre 12",
        "timbre movement 1", "timbre movement 2", "timbre movement 3", "timbre movement 4",
        "tempo", "loudness", "dynamics", "brightness", "brightness variation", "noisiness", "rolloff", "bass weight", "treble weight",
        "rhythmic density", "major/minor", "harmonic complexity",
    };

    public sealed record Sample(string Playlist, double[] Z, string Artist, IReadOnlySet<int> Genres);

    public static CalibrationResult Evaluate(IReadOnlyList<Sample> samples, int seed = 1)
    {
        var rng = new Random(seed);
        var lists = samples.Select(s => s.Playlist).Distinct().OrderBy(x => x).ToList();
        var half = lists.Where((_, i) => i % 2 == 0).ToHashSet();
        var a = samples.Where(s => half.Contains(s.Playlist)).ToList();
        var b = samples.Where(s => !half.Contains(s.Playlist)).ToList();
        int d = samples.Count > 0 ? samples[0].Z.Length : 0;
        var ones = Enumerable.Repeat(1.0, d).ToArray();

        // Weights learned on each half, scored on the other; averaged both ways.
        var wa = Weights(a); var wb = Weights(b);
        double heldOut = (Auc(b, (x, y) => -Dist(x.Z, y.Z, wa), rng) + Auc(a, (x, y) => -Dist(x.Z, y.Z, wb), rng)) / 2;
        var all = Weights(samples);
        var telling = all.Select((w, i) => (w, i)).OrderByDescending(x => x.w).Take(5).Select(x => Names.ElementAtOrDefault(x.i) ?? $"#{x.i}").ToList();
        double raw = Auc(samples, (x, y) => -Dist(x.Z, y.Z, ones), rng);
        double genre = Auc(samples, (x, y) => Jaccard(x.Genres, y.Genres), rng);
        return new CalibrationResult
        {
            At = DateTimeOffset.UtcNow, Playlists = lists.Count, Tracks = samples.Count,
            AucRaw = Math.Round(raw, 3), AucWeighted = Math.Round(heldOut, 3), AucGenre = Math.Round(genre, 3),
            AudioTrust = Math.Round(Trust(Math.Max(raw, heldOut)), 3), Weights = all, Telling = telling,
        };
    }

    /// <summary>Sound weight for the taste map's default mix: 0.1 at no signal (AUC .5), up to 0.8 at AUC ≥ .75.</summary>
    public static double Trust(double auc) => Math.Clamp(0.1 + (auc - 0.5) / 0.25 * 0.7, 0.1, 0.8);

    /// <summary>Fisher ratio per dimension (between-playlist / within-playlist variance) → weights with mean square 1.</summary>
    public static double[] Weights(IReadOnlyList<Sample> s)
    {
        if (s.Count == 0) return Array.Empty<double>();
        int d = s[0].Z.Length;
        var groups = s.GroupBy(x => x.Playlist).Where(g => g.Count() >= 3).ToList();
        var w = new double[d];
        for (int k = 0; k < d; k++)
        {
            double grand = s.Average(x => x.Z[k]);
            double between = groups.Sum(g => g.Count() * Math.Pow(g.Average(x => x.Z[k]) - grand, 2));
            double within = groups.Sum(g => { double m = g.Average(x => x.Z[k]); return g.Sum(x => Math.Pow(x.Z[k] - m, 2)); });
            w[k] = Math.Sqrt(Math.Max(0, between / Math.Max(1e-9, within)));
        }
        double ms = Math.Sqrt(w.Average(x => x * x));
        return w.Select(x => ms < 1e-9 ? 1 : Math.Clamp(x / ms, 0.2, 3)).ToArray();
    }

    /// <summary>P(similarity of a same-playlist, different-artist pair > a cross-playlist pair). Ties count half.</summary>
    public static double Auc(IReadOnlyList<Sample> s, Func<Sample, Sample, double> sim, Random rng, int pairs = 6000)
    {
        var byList = s.GroupBy(x => x.Playlist).Where(g => g.Count() >= 2).Select(g => g.ToList()).ToList();
        if (byList.Count < 2) return 0.5;
        double wins = 0; int n = 0;
        for (int t = 0; t < pairs * 4 && n < pairs; t++)
        {
            var g = byList[rng.Next(byList.Count)];
            var x = g[rng.Next(g.Count)]; var y = g[rng.Next(g.Count)];
            if (ReferenceEquals(x, y) || x.Artist == y.Artist) continue;
            var h = byList[rng.Next(byList.Count)];
            if (h == g) continue;
            var z = h[rng.Next(h.Count)];
            double within = sim(x, y), across = sim(x, z);
            wins += within > across ? 1 : within == across ? 0.5 : 0;
            n++;
        }
        return n == 0 ? 0.5 : wins / n;
    }

    static double Dist(double[] a, double[] b, double[] w)
    {
        double s = 0;
        for (int i = 0; i < a.Length; i++) { double d = (a[i] - b[i]) * w[i]; s += d * d; }
        return Math.Sqrt(s);
    }

    static double Jaccard(IReadOnlySet<int> a, IReadOnlySet<int> b)
    {
        if (a.Count == 0 || b.Count == 0) return 0;
        int i = a.Count(b.Contains);
        return i / (double)(a.Count + b.Count - i);
    }
}

/// <summary>
/// Runs a calibration on the user's PC: gathers ~24 public playlists across styles and moods, downloads up to 15
/// previews from each in small batches, lets the browser fingerprint them (the normal analysis queue), deletes each
/// clip once fingerprinted, then evaluates and applies the result.
/// </summary>
public sealed class CalibrationService
{
    public static readonly string[] Queries =
    {
        "chill", "workout", "party", "sad", "focus", "rock", "hip hop", "jazz", "country", "latin", "metal", "classical",
        "indie", "edm", "rnb", "reggae", "folk", "punk", "lofi", "soul", "blues", "kpop", "ambient", "disco",
    };

    readonly AppStore _store;
    readonly IPlaylistSearch? _search;
    readonly ClipCache _cache;
    readonly Prefetcher _pf;
    readonly HashSet<string> _pending = new();
    public string Status { get; private set; } = "idle";
    public int Total { get; private set; }
    public int Done { get; private set; }
    public bool Running { get; private set; }

    public CalibrationService(AppStore store, IPlaylistSearch? search, ClipCache cache, Prefetcher pf)
    {
        _store = store; _search = search; _cache = cache; _pf = pf;
        var prev = pf.Protected;
        pf.Protected = () => { var set = prev().ToHashSet(); lock (_pending) set.UnionWith(_pending); return set; };
        if (_store.Load<CalibrationResult>("calibration") is { } r) Apply(r);
    }

    public CalibrationResult? Result => _store.Load<CalibrationResult>("calibration");

    /// <summary>Uses the result: per-dimension fingerprint weights and the default trust in sound.</summary>
    public void Apply(CalibrationResult r)
    {
        if (r.Weights.Length == AudioDescriptor.Length) _store.Locked(() => _store.AudioWeights = r.Weights);
        TasteGP.DefaultParams.AudioVar = r.AudioTrust;
    }

    public async Task RunAsync(CancellationToken ct)
    {
        if (_search == null || Running) return;
        Running = true;
        try
        {
            Status = "finding public playlists";
            var tracks = new List<Track>();
            foreach (var q in Queries)
            {
                ct.ThrowIfCancellationRequested();
                try
                {
                    var pl = (await _search.SearchPlaylistsAsync(q, 3, ct)).FirstOrDefault(p => !tracks.Any(t => t.Source == "calib:" + p.Id));
                    if (pl == null) continue;
                    var list = (await _search.PlaylistTracksAsync(pl.Id, 30, Array.Empty<int>(), null, ct))
                        .GroupBy(t => t.ArtistKey).Select(g => g.First()).Take(15)
                        .Select(t => t with { Source = "calib:" + pl.Id }).ToList();
                    if (list.Count >= 5) tracks.AddRange(list);
                }
                catch (HttpRequestException) { }
            }
            Total = tracks.Count; Done = 0;
            _store.Locked(() => { foreach (var t in tracks) if (!_store.Tracks.ContainsKey(t.Key)) _store.Tracks[t.Key] = t; });
            var calib = tracks.ToDictionary(t => t.Key, t => t.Source[6..]);

            // Download in batches; the browser fingerprints them; delete each clip once it's done.
            var queue = new Queue<Track>(tracks.Where(t => !HasAudio(t.Key)));
            Done = tracks.Count - queue.Count;
            var idle = DateTime.UtcNow;
            while ((queue.Count > 0 || _pending.Count > 0) && DateTime.UtcNow - idle < TimeSpan.FromMinutes(3))
            {
                ct.ThrowIfCancellationRequested();
                while (queue.Count > 0 && _pending.Count < 12)
                {
                    var t = queue.Dequeue();
                    try { if (await _cache.EnsureAsync(t, "US", ct)) lock (_pending) _pending.Add(t.Key); else Total--; }
                    catch (HttpRequestException) { Total--; }
                }
                foreach (var k in _pending.ToList().Where(HasAudio))
                {
                    lock (_pending) _pending.Remove(k);
                    _cache.Remove(k);
                    Done++; idle = DateTime.UtcNow;
                }
                Status = $"fingerprinting {Done} of {Total} songs (keep HookMe open in the browser)";
                await Task.Delay(1000, ct);
            }

            var samples = _store.Locked(() => calib.Keys.Select(k => _store.Tracks.GetValueOrDefault(k)).OfType<Track>()
                .Where(t => t.Audio != null && t.AudioVersion == AudioDescriptor.Version)
                .Select(t => new CalibrationMath.Sample(calib[t.Key], _store.AudioStats.Standardize(t.Audio)!, t.ArtistKey, t.Genres)).Where(s => s.Z != null).ToList());
            if (samples.Count < 40) { Status = $"not enough fingerprints ({samples.Count}); try again"; return; }
            var r = CalibrationMath.Evaluate(samples);
            _store.Save("calibration", r);
            Apply(r);
            _store.SaveAll();
            Status = "done";
        }
        catch (OperationCanceledException) { Status = "stopped"; }
        finally
        {
            lock (_pending) { foreach (var k in _pending) _cache.Remove(k); _pending.Clear(); }
            Running = false;
        }
    }

    bool HasAudio(string key) => _store.Locked(() => _store.Tracks.GetValueOrDefault(key) is { Audio: not null } t && t.AudioVersion == AudioDescriptor.Version);
}

/// <summary>Finding public playlists by keyword (Deezer search), plus their tracks.</summary>
public interface IPlaylistSearch
{
    Task<List<PlaylistRef>> SearchPlaylistsAsync(string query, int limit, CancellationToken ct);
    Task<List<Track>> PlaylistTracksAsync(string playlistId, int limit, IEnumerable<int> genreHint, string? seedArtist, CancellationToken ct);
}
