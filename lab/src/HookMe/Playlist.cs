namespace HookMe;

/// <summary>Turns a session's votes into a playlist, with a one-line reason for every track.</summary>
public sealed class PlaylistBuilder
{
    readonly ICatalog _cat;
    readonly AppStore _store;
    public PlaylistBuilder(ICatalog cat, AppStore store) { _cat = cat; _store = store; }

    public async Task<List<PlaylistItem>> BuildAsync(RunRecord run, IReadOnlyList<PreferenceModel> models, Settings s,
                                                     IReadOnlyDictionary<int, string> genreNames, CancellationToken ct,
                                                     IReadOnlyList<TasteGP>? taste = null, Func<Track, Item>? itemOf = null)
    {
        bool duo = models.Count > 1;
        var voted = run.Votes.GroupBy(v => v.TrackKey).ToList();
        Track? T(string k) => _store.Locked(() => _store.Tracks.GetValueOrDefault(k));

        // 1. Tracks everyone liked in this session go first, loves before keeps.
        var liked = voted
            .Where(g => g.All(v => v.Vote is Vote.Love or Vote.Keep or Vote.Hooked) && g.Select(v => v.ProfileId).Distinct().Count() == models.Count)
            .Select(g => (track: T(g.Key), love: g.Count(v => v.Vote is Vote.Love or Vote.Hooked), hooked: g.Count(v => v.Vote == Vote.Hooked)))
            .Where(x => x.track != null)
            .OrderByDescending(x => x.hooked).ThenByDescending(x => x.love)
            .Select(x => new PlaylistItem(x.track!, 1.0, x.hooked > 0 ? HookWhy(x.hooked, models.Count, duo) : Why(x.love, models.Count, duo)))
            .ToList();

        // 2. Expand from the artists that landed: their other songs, then their neighbours.
        var expansion = new Dictionary<string, (Track t, string why)>();
        var seeds = liked.Select(l => l.Track).GroupBy(t => t.ArtistKey).Select(g => g.First()).Take(6).ToList();
        foreach (var seed in seeds)
        {
            try
            {
                foreach (var t in await _cat.ArtistTopAsync(seed.ArtistId, seed.Artist, 4, seed.Genres, seed.Artist, ct))
                    expansion.TryAdd(t.Key, (t, $"More from {seed.Artist}, which you liked"));
                foreach (var rel in Discovery.OrderByPopularityFit(await _cat.RelatedArtistsAsync(seed.ArtistId, seed.Artist, ct), s).Take(3))
                    foreach (var t in await _cat.ArtistTopAsync(rel.Id, rel.Name, 2, seed.Genres, seed.Artist, ct))
                        expansion.TryAdd(t.Key, (t, $"Sounds like {seed.Artist}"));
            }
            catch (HttpRequestException) { /* playlist still works from the pool */ }
        }

        // 3. The unsampled pool fills any gap.
        var likedKeys = liked.Select(l => l.Track.Key).ToHashSet();
        var pool = _store.Locked(() => _store.Tracks.Values.Where(t => !likedKeys.Contains(t.Key) && !t.Source.StartsWith("calib:") && !models.Any(m => m.Seen.Contains(t.Key))).ToList());
        foreach (var t in pool) expansion.TryAdd(t.Key, (t, ""));

        int slots = Math.Max(0, s.PlaylistLength - liked.Count);
        var candidates = expansion.Values.Select(x => x.t).Where(t => !likedKeys.Contains(t.Key)).ToList();
        foreach (var t in candidates) _store.Locked(() => { if (!_store.Tracks.ContainsKey(t.Key)) _store.Tracks[t.Key] = t; });

        if (taste is { Count: > 0 } && itemOf != null)
        {
            // Taste map: confident ranking with diversity, reasons from the nearest song you liked, flow ordering.
            var ranked = PlaylistRanker.Rank(candidates.Select(t => (t, itemOf(t))).ToList(), taste, slots);
            var items = liked.Take(s.PlaylistLength).ToList();
            foreach (var (t, score) in ranked)
            {
                var why = expansion[t.Key].why;
                if (!duo && (why == "" || why.StartsWith("Sounds like"))) why = PlaylistRanker.SoundsLike(itemOf(t), taste[0], k => _store.Locked(() => _store.Tracks.GetValueOrDefault(k))) ?? why;
                if (why == "" && t.Source.StartsWith("playlist:") && t.SeedArtist != null) why = $"Often playlisted with {t.SeedArtist}";
                if (why == "") why = t.Source.StartsWith("bridge:") && duo ? "A bridge between your two tastes" : GenreWhy(t, models, genreNames);
                items.Add(new PlaylistItem(t, Math.Round(score, 3), why));
            }
            return PlaylistRanker.Sequence(items, i => PlaylistRanker.Intensity(itemOf(i.Track)), i => i.Track.ArtistKey);
        }

        var sel = new Selector(new Random(run.Id.GetHashCode()));
        var picks = sel.Pick(candidates, slots, models, run.Mood, s, liked.Select(l => l.Track), sampled: false);

        var result = liked.Take(s.PlaylistLength).ToList();
        foreach (var t in picks)
        {
            double score = sel.Score(t, models, run.Mood, s, sampled: false);
            var why = expansion[t.Key].why;
            if (why == "") why = t.Source.StartsWith("bridge:") && duo ? "A bridge between your two tastes" : GenreWhy(t, models, genreNames);
            result.Add(new PlaylistItem(t, Math.Round(score, 3), why));
            _store.Locked(() => { if (!_store.Tracks.ContainsKey(t.Key)) _store.Tracks[t.Key] = t; });
        }
        return result;
    }

    static string HookWhy(int hooked, int people, bool duo) =>
        !duo ? "It hooked you" : hooked == people ? "It hooked both of you" : "It hooked one of you, and the other liked it";

    static string Why(int loves, int people, bool duo) => (duo, loves) switch
    {
        (false, > 0) => "You loved this sample",
        (false, _) => "You kept this sample",
        (true, var l) when l == people => "You both loved this sample",
        (true, > 0) => "Loved by one of you, kept by the other",
        _ => "You both kept this sample",
    };

    static string GenreWhy(Track t, IReadOnlyList<PreferenceModel> models, IReadOnlyDictionary<int, string> names)
    {
        var best = t.Genres.Select(g => (g, mean: models.Min(m => m.GenreMean(g)))).OrderByDescending(x => x.mean).FirstOrDefault();
        if (t.Genres.Count == 0 || best.mean < 0.55) return "A wildcard that fits your settings";
        return $"{names.GetValueOrDefault(best.g, "This genre")} is landing with you ({best.mean * 100:0}% fit)";
    }

    /// <summary>Head-to-head tie-breakers: pairs of liked tracks whose scores are close.</summary>
    public static List<(Track a, Track b)> PlayoffPairs(IEnumerable<Track> liked, IReadOnlyList<PreferenceModel> models, Mood mood, Settings s, int maxPairs = 5)
    {
        var sel = new Selector(new Random(1));
        var ranked = liked.Select(t => (t, sc: sel.Score(t, models, mood, s, sampled: false))).OrderByDescending(x => x.sc).ToList();
        var pairs = new List<(Track, Track)>();
        for (int i = 0; i + 1 < ranked.Count && pairs.Count < maxPairs; i += 2)
            if (Math.Abs(ranked[i].sc - ranked[i + 1].sc) < 0.15 && ranked[i].t.ArtistKey != ranked[i + 1].t.ArtistKey)
                pairs.Add((ranked[i].t, ranked[i + 1].t));
        return pairs;
    }
}

public static class Exports
{
    /// <summary>CSV that Soundiiz and TuneMyMusic import into Amazon Music. ISRC makes matching exact where present.</summary>
    public static string AmazonCsv(IEnumerable<PlaylistItem> items)
    {
        var sb = new System.Text.StringBuilder("Title,Artist,Album,ISRC\r\n");
        foreach (var i in items)
            sb.Append(Csv(i.Track.Title)).Append(',').Append(Csv(i.Track.Artist)).Append(',')
              .Append(Csv(i.Track.Album)).Append(',').Append(Csv(i.Track.Isrc ?? "")).Append("\r\n");
        return sb.ToString();
    }

    public static string Csv(string v)
    {
        // Leading = + - @ would run as formulas if someone opens the file in Excel.
        if (v.Length > 0 && "=+-@".Contains(v[0])) v = "'" + v;
        return v.IndexOfAny(new[] { ',', '"', '\r', '\n' }) >= 0 ? "\"" + v.Replace("\"", "\"\"") + "\"" : v;
    }

    public static string AmazonSearchUrl(Track t) => "https://music.amazon.com/search/" + Uri.EscapeDataString($"{t.Artist} {t.Title}");
    public static string YouTubeSearchUrl(Track t) => "https://www.youtube.com/results?search_query=" + Uri.EscapeDataString($"{t.Artist} {t.Title} official");
}

/// <summary>
/// Banger-first ranking for the taste-map algorithm:
///   1. Score each candidate by a *confident* estimate (lower bound μ − 0.5σ of the joint value), so a song the
///      model is sure about beats a lucky guess.
///   2. Pick greedily with a diversity penalty (maximal marginal relevance): a song that sounds like one already
///      chosen loses points; at most two per artist.
///   3. Order for flow: build up in intensity, peak around two-thirds in, ease out; no artist twice in a row.
/// </summary>
public static class PlaylistRanker
{
    /// <summary>Diversity penalty and confidence penalty (tuned in the simulator: see LEDGER).</summary>
    public static double Lambda = 0.15, Caution = 0.3;

    public static List<(Track t, double score)> Rank(IReadOnlyList<(Track t, Item x)> candidates, IReadOnlyList<TasteGP> gps, int k)
    {
        var scored = candidates.Select(c =>
        {
            var j = Acquisition.Joint(gps.Select(g => g.Predict(c.x)).ToList());
            return (c.t, c.x, score: j.mu - Caution * j.sd);
        }).OrderByDescending(c => c.score).Take(Math.Max(k * 6, 60)).ToList();
        double norm = Math.Max(1e-9, gps[0].ItemKernel(scored.FirstOrDefault().x ?? candidates[0].x, scored.FirstOrDefault().x ?? candidates[0].x));
        var chosen = new List<(Track t, Item x, double score)>();
        var perArtist = new Dictionary<string, int>();
        while (chosen.Count < k && scored.Count > 0)
        {
            int best = -1; double bestV = double.MinValue;
            for (int i = 0; i < scored.Count; i++)
            {
                if (perArtist.GetValueOrDefault(scored[i].t.ArtistKey) >= 2) continue;
                double maxSim = chosen.Count == 0 ? 0 : chosen.Max(c => gps[0].ItemKernel(c.x, scored[i].x)) / norm;
                double v = scored[i].score - Lambda * maxSim;
                if (v > bestV) { bestV = v; best = i; }
            }
            if (best < 0) break;
            chosen.Add(scored[best]);
            perArtist[scored[best].t.ArtistKey] = perArtist.GetValueOrDefault(scored[best].t.ArtistKey) + 1;
            scored.RemoveAt(best);
        }
        return chosen.Select(c => (c.t, c.score)).ToList();
    }

    /// <summary>Intensity from the fingerprint (loudness + rhythmic density); null without audio.</summary>
    public static double? Intensity(Item x) => x.Audio is { Length: AudioDescriptor.Length } a
        ? a[AudioDescriptor.Energy] + 0.5 * a[AudioDescriptor.OnsetRate] + 0.3 * a[AudioDescriptor.Tempo] : null;

    /// <summary>Arc ordering: low → high (peak at ~2/3) → lower, then fix same-artist neighbours.</summary>
    public static List<T> Sequence<T>(IReadOnlyList<T> items, Func<T, double?> intensity, Func<T, string> artist)
    {
        if (items.Count < 4 || items.All(i => intensity(i) == null)) return items.ToList();
        var sorted = items.OrderBy(i => intensity(i) ?? 0).ToList();
        int peak = (int)Math.Round(items.Count * 2 / 3.0);
        var rising = new List<T>(); var falling = new List<T>();
        // Alternate the sorted list into the rising side and the falling side; the loudest lands at the peak.
        for (int i = 0; i < sorted.Count; i++)
            if (rising.Count < peak && (i % 3 != 2 || falling.Count >= items.Count - peak)) rising.Add(sorted[i]); else falling.Add(sorted[i]);
        falling.Reverse();
        // Walk the arc, but never put an artist twice in a row: take the next song by a different artist, unless one
        // artist has so many songs left that it must be placed now to still fit between the others.
        var pending = rising.Concat(falling).ToList();
        var order = new List<T>();
        while (pending.Count > 0)
        {
            string? last = order.Count > 0 ? artist(order[^1]) : null;
            var crowded = pending.GroupBy(artist).Where(g => g.Key != last && g.Count() * 2 >= pending.Count + 1).Select(g => g.Key).FirstOrDefault();
            int idx = crowded != null ? pending.FindIndex(p => artist(p) == crowded) : pending.FindIndex(p => artist(p) != last);
            if (idx < 0) idx = 0;
            order.Add(pending[idx]);
            pending.RemoveAt(idx);
        }
        return order;
    }

    /// <summary>"Sounds like X, which you loved": the most similar song this listener rated highly.</summary>
    public static string? SoundsLike(Item x, TasteGP gp, Func<string, Track?> track)
    {
        var best = gp.Observations.Where(o => o.Y >= 0.4 && o.X.Key != x.Key)
            .Select(o => (o, sim: gp.ItemKernel(o.X, x))).OrderByDescending(p => p.sim).FirstOrDefault();
        if (best.o == null || best.sim < 0.35 || track(best.o.X.Key) is not { } t) return null;
        string verb = best.o.Y >= 1 ? "hooked you" : best.o.Y >= 0.7 ? "you loved" : "you kept";
        return $"Sounds like {t.Title} by {t.Artist}, which {verb}";
    }
}
