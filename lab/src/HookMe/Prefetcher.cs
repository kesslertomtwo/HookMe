namespace HookMe;

/// <summary>
/// Keeps ~2.5x a session's worth of clips ready in the background (votes reject many of them),
/// throws out clips the user would never want, and respects the disk cap.
/// </summary>
public sealed class Prefetcher : BackgroundService
{
    public const double Overstock = 2.5;
    readonly AppStore _store;
    readonly Discovery _discovery;
    readonly ClipCache _cache;
    readonly ILogger<Prefetcher> _log;
    readonly SemaphoreSlim _kick = new(0);
    readonly SemaphoreSlim _pass = new(1, 1);
    readonly Random _rng = new();

    public IReadOnlyList<string> ActiveProfiles { get; set; } = new[] { "me" };
    public string Status { get; private set; } = "idle";
    public string? LastError { get; private set; }
    public ContextSignals? Signals { get; set; }
    /// <summary>Clips an open session has queued or may replay in the playoff; never evicted mid-session.</summary>
    public Func<IReadOnlySet<string>> Protected { get; set; } = () => new HashSet<string>();

    public Prefetcher(AppStore store, Discovery discovery, ClipCache cache, ILogger<Prefetcher> log)
    { _store = store; _discovery = discovery; _cache = cache; _log = log; }

    public void Kick() => _kick.Release();

    protected override async Task ExecuteAsync(CancellationToken stop)
    {
        while (!stop.IsCancellationRequested)
        {
            try { await RunPassAsync(null, stop); LastError = null; }
            catch (OperationCanceledException) when (stop.IsCancellationRequested) { break; }
            catch (Exception ex) { LastError = ex.Message; _log.LogWarning(ex, "Prefetch pass failed"); }
            await _kick.WaitAsync(TimeSpan.FromMinutes(2), stop).ContinueWith(_ => { });
        }
    }

    (List<PreferenceModel> models, Settings s) Context()
    {
        var ids = ActiveProfiles.Count > 0 ? ActiveProfiles : new[] { _store.Profiles[0].Id };
        return (ids.Select(_store.Model).ToList(), _store.Profile(ids[0]).Settings);
    }

    public int Target()
    {
        var p = _store.Profile(ActiveProfiles.FirstOrDefault() ?? _store.Profiles[0].Id);
        return Math.Max(40, (int)Math.Ceiling(Selector.SessionSize(p.Settings, p.AvgDecisionMs) * Overstock));
    }

    /// <summary>Tracks whose clip is worth keeping for the active profile(s): unseen, not rejected, genre not hated/sunk.</summary>
    public static bool Wanted(Track t, IReadOnlyList<PreferenceModel> models, Settings s)
    {
        if (t.Source.StartsWith("calib:")) return false;   // calibration songs are measured, never sampled
        if (t.Genres.Any(s.HatedGenres.Contains) || !Lang.Allowed(t, s)) return false;
        foreach (var m in models)
        {
            if (m.Seen.Contains(t.Key) || m.Rejected.Contains(t.Key)) return false;
            foreach (var g in t.Genres)
            {
                var (a, b) = m.Blended(Mood.Any, $"g:{g}");
                if (a + b - 2 >= 3 && a / (a + b) < 0.25) return false;   // genre clearly sunk
            }
        }
        return true;
    }

    /// <summary>Cached clips without a current sound fingerprint: the ones about to be sampled first.</summary>
    public List<Track> AnalysisTodo(int n)
    {
        var ready = ReadyTracks().Where(t => t.Audio == null || t.AudioVersion != AudioDescriptor.Version).ToList();
        if (ready.Count >= n) return ready.Take(n).ToList();
        var others = _store.Locked(() => _store.Clips.Keys.Select(k => _store.Tracks.GetValueOrDefault(k)).OfType<Track>()
            .Where(t => (t.Audio == null || t.AudioVersion != AudioDescriptor.Version) && !ready.Contains(t)).Take(n - ready.Count).ToList());
        return ready.Concat(others).ToList();
    }

    public List<Track> ReadyTracks() => _store.Locked(() =>
    {
        var (models, s) = Context();
        return _store.Clips.Keys.Select(k => _store.Tracks.GetValueOrDefault(k)).OfType<Track>()
            .Where(t => Wanted(t, models, s)).ToList();
    });

    /// <summary>One stocking pass. minReady lets a session ask for "just enough to start" quickly.</summary>
    public async Task RunPassAsync(int? minReady, CancellationToken ct)
    {
        await _pass.WaitAsync(ct);
        try
        {
            var (models, s) = Context();
            _cache.Evict((long)s.CacheCapMb * 1024 * 1024, k => !_store.Tracks.TryGetValue(k, out var t) || !Wanted(t, models, s), Protected());
            int target = minReady ?? Target();
            int ready = ReadyTracks().Count;
            if (ready >= target) { Status = $"ready ({ready} clips)"; return; }

            int need = target - ready;
            List<Track> Uncached() => _store.Locked(() => _store.Tracks.Values
                .Where(t => !_store.Clips.ContainsKey(t.Key) && Wanted(t, models, s)).ToList());
            var pool = Uncached();
            for (int i = 0; i < 3 && pool.Count < need * 2; i++)
            {
                Status = "discovering music";
                if (await _discovery.ExpandAsync(models, s, ct) == 0 && i > 0) break;
                pool = Uncached();
            }

            Status = $"caching {need} clips";
            int want = Math.Min(pool.Count, (int)(need * 1.3));
            List<Track> picks;
            if (s.Algorithm == "classic") picks = new Selector(_rng).Pick(pool, want, models, Mood.Any, s);
            else
            {
                // Stock what the taste map finds promising *or* uncertain (upper confidence bound): good samples and
                // good probes. Uncached songs have no fingerprint yet, so this leans on metadata.
                var taste = new TasteService(_store);
                var gps = (ActiveProfiles.Count > 0 ? ActiveProfiles : new[] { _store.Profiles[0].Id }).Select(p => taste.Build(p, Mood.Any)).ToList();
                var perArtist = new Dictionary<string, int>();
                picks = pool.Where(t => !t.Genres.Any(s.HatedGenres.Contains))
                    .Select(t => (t, j: Acquisition.Joint(gps.Select(g => g.Predict(taste.ItemOf(t))).ToList())))
                    .OrderByDescending(x => x.j.mu + 0.8 * x.j.sd + 0.05 * _rng.NextDouble())
                    .Where(x => (perArtist[x.t.ArtistKey] = perArtist.GetValueOrDefault(x.t.ArtistKey) + 1) <= 2)
                    .Take(want).Select(x => x.t).ToList();
            }
            int got = 0;
            await Parallel.ForEachAsync(picks, new ParallelOptions { MaxDegreeOfParallelism = 4, CancellationToken = ct }, async (t, c) =>
            {
                if (Volatile.Read(ref got) >= need) return;
                try { if (await _cache.EnsureAsync(t, s.Country, c)) Interlocked.Increment(ref got); }
                catch (HttpRequestException) { }
            });
            await EnrichContextAsync(models, ct);
            PruneCatalog(models);
            _store.SaveAll();
            Status = $"ready ({ReadyTracks().Count} clips)";
        }
        finally { _pass.Release(); }
    }

    /// <summary>
    /// Crowd signals for the artists that matter now: the listeners' favourites first (they anchor similarity),
    /// then artists of clips about to be sampled. Bounded per pass to stay polite to the APIs.
    /// </summary>
    async Task EnrichContextAsync(IReadOnlyList<PreferenceModel> models, CancellationToken ct)
    {
        if (Signals is not { Enabled: true }) return;
        Status = "learning which artists go together";
        var favourites = models.SelectMany(m => m.TopArtists(Mood.Any, 8).Select(a => (a.artistKey, id: m.ArtistIds.GetValueOrDefault(a.artistKey) ?? "am:" + a.artistKey,
            name: m.ArtistNames.GetValueOrDefault(a.artistKey) ?? a.artistKey)));
        var upcoming = ReadyTracks().Select(t => (t.ArtistKey, id: t.ArtistId, name: t.Artist));
        try { await Signals.EnrichAsync(favourites.Concat(upcoming), 25, ct); }
        catch (Exception ex) when (ex is HttpRequestException or TaskCanceledException && !ct.IsCancellationRequested) { LastError = ex.Message; }
    }

    /// <summary>Keeps the track list from growing without bound: drop uncached, unseen tracks past 20k.</summary>
    void PruneCatalog(IReadOnlyList<PreferenceModel> models) => _store.Locked(() =>
    {
        if (_store.Tracks.Count <= 20_000) return;
        var keep = new HashSet<string>(_store.Runs.SelectMany(r => r.Playlist.Select(p => p.Track.Key)));
        foreach (var k in _store.Tracks.Keys.ToList())
            if (_store.Tracks.Count > 15_000 && !_store.Clips.ContainsKey(k) && !keep.Contains(k) && !models.Any(m => m.Seen.Contains(k)))
                _store.Tracks.Remove(k);
    });
}
