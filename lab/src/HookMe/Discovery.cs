namespace HookMe;

/// <summary>Grows the candidate pool from the catalog, steered by the sliders and what the model has learned.</summary>
public sealed class Discovery
{
    readonly ICatalog _cat;
    readonly AppStore _store;
    readonly Random _rng;
    List<Genre>? _genres;
    /// <summary>Crowd signals (playlist co-occurrence etc.); optional.</summary>
    public ContextSignals? Signals { get; set; }

    public Discovery(ICatalog cat, AppStore store, Random rng) { _cat = cat; _store = store; _rng = rng; }

    public async Task<List<Genre>> GenresAsync(CancellationToken ct)
    {
        if (_genres is { Count: > 0 }) return _genres;
        try { _genres = await _cat.GenresAsync(ct); _store.Save("genres", _genres); }
        catch (Exception) when (!ct.IsCancellationRequested) { _genres = _store.Load<List<Genre>>("genres") ?? new(); }
        return _genres;
    }

    /// <summary>
    /// Familiar: genres you've liked get almost all the weight, unknown ones little.
    /// Adventurous: every non-hated genre is equally likely, including ones you've never heard.
    /// </summary>
    internal static double GenreWeight(int genreId, IReadOnlyList<PreferenceModel> models, Settings s)
    {
        if (s.HatedGenres.Contains(genreId)) return 0;
        double familiar = models.Min(m =>
        {
            var (a, b) = m.Blended(Mood.Any, $"g:{genreId}");
            double mean = a / (a + b), ev = a + b - 2;
            return ev < 0.5 ? 0.15 : mean * mean;
        });
        if (s.LovedGenres.Contains(genreId)) familiar = Math.Max(familiar, 1.0);
        return familiar + (1.0 - familiar) * s.Adventure;
    }

    internal static List<int> PickGenres(IEnumerable<Genre> genres, IReadOnlyList<PreferenceModel> models, Settings s, Random rng)
    {
        // Range sets how many genres a pass draws from: one lane = 2, all over the map = 8.
        int k = (int)Math.Round(2 + 6 * s.Range);
        var weighted = genres.Select(g => (g.Id, w: GenreWeight(g.Id, models, s))).Where(x => x.w > 0).ToList();
        var picked = new List<int>();
        while (picked.Count < k && weighted.Count > 0)
        {
            double r = rng.NextDouble() * weighted.Sum(x => x.w);
            int i = 0;
            for (; i < weighted.Count - 1; i++) { r -= weighted[i].w; if (r <= 0) break; }
            picked.Add(weighted[i].Id);
            weighted.RemoveAt(i);
        }
        return picked;
    }

    /// <summary>Adds new, unseen tracks to the store. Returns how many were added.</summary>
    public async Task<int> ExpandAsync(IReadOnlyList<PreferenceModel> models, Settings s, CancellationToken ct)
    {
        var found = new List<Track>();
        var genres = await GenresAsync(ct);
        foreach (var gid in PickGenres(genres, models, s, _rng))
        {
            try { found.AddRange(await _cat.GenreChartAsync(gid, 100, s.Country, ct)); }
            catch (HttpRequestException) { /* one bad genre shouldn't stop the pass */ }
        }

        // Follow liked artists into their neighbours. Familiar follows more seeds; indie goes one hop further out.
        int seeds = (int)Math.Round(6 - 4 * s.Adventure);
        var top = models.SelectMany(m => m.TopArtists(Mood.Any, seeds)).GroupBy(x => x.artistKey).Select(g => g.First()).Take(seeds).ToList();
        foreach (var (artistKey, _, _) in top)
        {
            try
            {
                var seedName = models.Select(m => m.ArtistNames.GetValueOrDefault(artistKey)).FirstOrDefault(n => n != null) ?? artistKey;
                var seedId = models.Select(m => m.ArtistIds.GetValueOrDefault(artistKey)).FirstOrDefault(n => n != null) ?? "am:" + artistKey;
                var seedGenres = _store.Locked(() => _store.Tracks.Values.Where(t => t.ArtistKey == artistKey).SelectMany(t => t.Genres).Distinct().ToList());
                var related = OrderByPopularityFit(await _cat.RelatedArtistsAsync(seedId, seedName, ct), s).Take(4).ToList();
                if (s.Popularity < 0.35 && related.Count > 0)
                    related.AddRange(OrderByPopularityFit(await _cat.RelatedArtistsAsync(related[^1].Id, related[^1].Name, ct), s).Take(2));
                foreach (var rel in related)
                    found.AddRange(await _cat.ArtistTopAsync(rel.Id, rel.Name, 3, seedGenres, seedName, ct));
            }
            catch (HttpRequestException) { }
        }
        // "Often playlisted with": tracks from public playlists featuring the two strongest liked artists.
        if (Signals is { Enabled: true })
            foreach (var (artistKey, _, _) in top.Take(2))
            {
                var name = models.Select(m => m.ArtistNames.GetValueOrDefault(artistKey)).FirstOrDefault(n => n != null) ?? artistKey;
                var seedGenres = _store.Locked(() => _store.Tracks.Values.Where(t => t.ArtistKey == artistKey).SelectMany(t => t.Genres).Distinct().ToList());
                try { found.AddRange(await Signals.PlaylistNeighborsAsync(artistKey, name, seedGenres, 2, ct)); } catch (HttpRequestException) { }
            }

        if (models.Count == 2)
        {
            try { found.AddRange(await BridgeAsync(models[0], models[1], ct)); }
            catch (HttpRequestException) { }
        }
        return Merge(found, models);
    }

    /// <summary>
    /// Bridge artists for two listeners: artists related to both people's favourites, plus either person's
    /// favourite if it's related to the other's. Their top tracks are where two tastes overlap.
    /// </summary>
    public async Task<List<Track>> BridgeAsync(PreferenceModel a, PreferenceModel b, CancellationToken ct)
    {
        async Task<(Dictionary<string, ArtistRef> related, List<string> tops)> Around(PreferenceModel m)
        {
            var related = new Dictionary<string, ArtistRef>();
            var tops = m.TopArtists(Mood.Any, 3).Select(x => x.artistKey).ToList();
            foreach (var key in tops)
            {
                var name = m.ArtistNames.GetValueOrDefault(key) ?? key;
                var id = m.ArtistIds.GetValueOrDefault(key) ?? "am:" + key;
                foreach (var r in await _cat.RelatedArtistsAsync(id, name, ct))
                    related.TryAdd(ItunesPreviews.Norm(r.Name), r);
            }
            return (related, tops);
        }
        var (ra, topsA) = await Around(a);
        var (rb, topsB) = await Around(b);
        var bridges = ra.Keys.Intersect(rb.Keys).Select(k => ra[k])
            .Concat(topsA.Where(rb.ContainsKey).Select(k => rb[k]))
            .Concat(topsB.Where(ra.ContainsKey).Select(k => ra[k]))
            .GroupBy(x => ItunesPreviews.Norm(x.Name)).Select(g => g.First()).Take(5).ToList();
        var result = new List<Track>();
        foreach (var br in bridges)
        {
            var genres = _store.Locked(() => _store.Tracks.Values.Where(t => t.ArtistKey == ItunesPreviews.Norm(br.Name)).SelectMany(t => t.Genres).Distinct().ToList());
            foreach (var t in await _cat.ArtistTopAsync(br.Id, br.Name, 3, genres, null, ct))
                result.Add(t with { Source = "bridge:" + br.Id });
        }
        return result;
    }

    /// <summary>Closest to the Indie↔Superstar slider first. Fans are log-scaled to [0,1] like track rank.</summary>
    internal static IEnumerable<ArtistRef> OrderByPopularityFit(IEnumerable<ArtistRef> artists, Settings s) =>
        artists.OrderBy(a => Math.Abs(Math.Clamp(Math.Log10(a.Fans + 1) / 7.0, 0, 1) - s.Popularity));

    internal int Merge(IEnumerable<Track> found, IReadOnlyList<PreferenceModel> models) => _store.Locked(() =>
    {
        int added = 0;
        foreach (var t in found)
        {
            if (models.Any(m => m.Seen.Contains(t.Key))) continue;
            if (_store.Tracks.TryGetValue(t.Key, out var existing))
                existing.Genres.UnionWith(t.Genres);            // same track reached from another genre chart
            else { _store.Tracks[t.Key] = t; added++; }
        }
        return added;
    });
}
