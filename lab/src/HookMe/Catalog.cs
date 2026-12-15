using System.Text.Json;

namespace HookMe;

public sealed record ArtistRef(string Id, string Name, int Fans);

/// <summary>Music metadata + preview source. Deezer's public (no-login) API is the implementation; tests use a fake.</summary>
public interface ICatalog
{
    Task<List<Genre>> GenresAsync(CancellationToken ct);
    /// <summary>Top tracks for a genre in a music region (ISO country code).</summary>
    Task<List<Track>> GenreChartAsync(int genreId, int limit, string country, CancellationToken ct);
    Task<List<ArtistRef>> RelatedArtistsAsync(string artistId, string artistName, CancellationToken ct);
    Task<List<Track>> ArtistTopAsync(string artistId, string artistName, int limit, IEnumerable<int> genreHint, string? seedArtist, CancellationToken ct);
    /// <summary>Fresh preview URL (Deezer's expire), ISRC and release year.</summary>
    Task<Track?> RefreshAsync(Track t, CancellationToken ct);
    /// <summary>Last non-fatal problem (e.g. a regional chart fell back), shown in the status line.</summary>
    string? LastWarning => null;
}

/// <summary>Spaces requests so we stay under a provider's rate limit (Deezer: 50 requests / 5 s).</summary>
public sealed class Throttle
{
    readonly SemaphoreSlim _gate = new(1, 1);
    readonly TimeSpan _gap;
    DateTime _next = DateTime.MinValue;
    public Throttle(TimeSpan gap) => _gap = gap;
    public async Task WaitAsync(CancellationToken ct)
    {
        await _gate.WaitAsync(ct);
        try
        {
            var wait = _next - DateTime.UtcNow;
            if (wait > TimeSpan.Zero) await Task.Delay(wait, ct);
            _next = DateTime.UtcNow + _gap;
        }
        finally { _gate.Release(); }
    }
}

public sealed class DeezerCatalog : ICatalog
{
    public const string Base = "https://api.deezer.com";
    readonly HttpClient _http;
    readonly Throttle _throttle;
    readonly Dictionary<string, (DateTime at, List<Track> tracks)> _chartCache = new();

    readonly TimeSpan _quotaBackoff;

    public DeezerCatalog(HttpClient http, TimeSpan? gap = null, TimeSpan? quotaBackoff = null)
    {
        _http = http;
        _quotaBackoff = quotaBackoff ?? TimeSpan.FromSeconds(5);
        _throttle = new Throttle(gap ?? TimeSpan.FromMilliseconds(120));
    }

    async Task<JsonElement> GetAsync(string path, CancellationToken ct)
    {
        for (int attempt = 0; ; attempt++)
        {
            await _throttle.WaitAsync(ct);
            using var resp = await _http.GetAsync(Base + path, ct);
            resp.EnsureSuccessStatusCode();
            using var doc = JsonDocument.Parse(await resp.Content.ReadAsStreamAsync(ct));
            var root = doc.RootElement.Clone();
            if (root.TryGetProperty("error", out var err))
            {
                // code 4 = quota exceeded: back off once, then give up.
                if (attempt == 0 && err.TryGetProperty("code", out var c) && c.GetInt32() == 4)
                { await Task.Delay(_quotaBackoff, ct); continue; }
                throw new HttpRequestException($"Deezer error on {path}: {err}");
            }
            return root;
        }
    }

    public async Task<List<Genre>> GenresAsync(CancellationToken ct)
    {
        var root = await GetAsync("/genre", ct);
        return root.GetProperty("data").EnumerateArray()
            .Select(g => new Genre(g.GetProperty("id").GetInt32(), g.GetProperty("name").GetString() ?? ""))
            .Where(g => g.Id != 0).ToList();
    }

    /// <summary>Deezer localises charts by the caller's IP; <paramref name="country"/> can't change that.</summary>
    public async Task<List<Track>> GenreChartAsync(int genreId, int limit, string country, CancellationToken ct)
    {
        var key = $"{genreId}:{limit}";
        lock (_chartCache)
            if (_chartCache.TryGetValue(key, out var hit) && DateTime.UtcNow - hit.at < TimeSpan.FromHours(6)) return hit.tracks;
        var root = await GetAsync($"/chart/{genreId}/tracks?limit={limit}", ct);
        var list = root.GetProperty("data").EnumerateArray().Select(e => ParseTrack(e, new[] { genreId }, $"chart:{genreId}", null)).ToList();
        lock (_chartCache) _chartCache[key] = (DateTime.UtcNow, list);
        return list;
    }

    public async Task<List<ArtistRef>> RelatedArtistsAsync(string artistId, string artistName, CancellationToken ct)
    {
        var root = await GetAsync($"/artist/{Uri.EscapeDataString(artistId)}/related?limit=20", ct);
        return root.GetProperty("data").EnumerateArray().Select(a => new ArtistRef(
            a.GetProperty("id").GetRawText().Trim('"'), a.GetProperty("name").GetString() ?? "",
            a.TryGetProperty("nb_fan", out var f) ? f.GetInt32() : 0)).ToList();
    }

    public async Task<List<Track>> ArtistTopAsync(string artistId, string artistName, int limit, IEnumerable<int> genreHint, string? seedArtist, CancellationToken ct)
    {
        var root = await GetAsync($"/artist/{Uri.EscapeDataString(artistId)}/top?limit={limit}", ct);
        return root.GetProperty("data").EnumerateArray()
            .Select(e => ParseTrack(e, genreHint, $"artist:{artistId}", seedArtist)).ToList();
    }

    public async Task<Track?> RefreshAsync(Track t, CancellationToken ct)
    {
        if (!t.Key.StartsWith("dz:")) return null;
        var e = await GetAsync($"/track/{t.Key[3..]}", ct);
        int? year = e.TryGetProperty("release_date", out var rd) && rd.GetString() is { Length: >= 4 } s && int.TryParse(s[..4], out var y) && y > 1900 ? y : t.Year;
        return t with
        {
            PreviewUrl = e.TryGetProperty("preview", out var p) ? NullIfEmpty(p.GetString()) : t.PreviewUrl,
            Isrc = e.TryGetProperty("isrc", out var i) ? NullIfEmpty(i.GetString()) : t.Isrc,
            Year = year,
        };
    }

    public async Task<List<PlaylistRef>> SearchPlaylistsAsync(string query, int limit, CancellationToken ct)
    {
        var root = await GetAsync($"/search/playlist?limit={limit}&q={Uri.EscapeDataString(query)}", ct);
        return root.GetProperty("data").EnumerateArray()
            .Select(p => new PlaylistRef(p.GetProperty("id").GetRawText().Trim('"'), p.TryGetProperty("title", out var t) ? t.GetString() ?? "" : "")).ToList();
    }

    public async Task<List<PlaylistRef>> ArtistPlaylistsAsync(string artistId, int limit, CancellationToken ct)
    {
        var root = await GetAsync($"/artist/{Uri.EscapeDataString(artistId)}/playlists?limit={limit}", ct);
        return root.GetProperty("data").EnumerateArray()
            .Select(p => new PlaylistRef(p.GetProperty("id").GetRawText().Trim('"'), p.TryGetProperty("title", out var t) ? t.GetString() ?? "" : "")).ToList();
    }

    public async Task<List<Track>> PlaylistTracksAsync(string playlistId, int limit, IEnumerable<int> genres, string? seed, CancellationToken ct)
    {
        var root = await GetAsync($"/playlist/{Uri.EscapeDataString(playlistId)}/tracks?limit={limit}", ct);
        return root.GetProperty("data").EnumerateArray().Where(e => e.TryGetProperty("artist", out _))
            .Select(e => ParseTrack(e, genres, "playlist:" + playlistId, seed)).ToList();
    }

    public async Task<string?> FindArtistIdAsync(string name, CancellationToken ct)
    {
        var root = await GetAsync($"/search/artist?limit=5&q={Uri.EscapeDataString(name)}", ct);
        var list = root.GetProperty("data").EnumerateArray().ToList();
        var want = ItunesPreviews.Norm(name);
        var hit = list.FirstOrDefault(a => ItunesPreviews.Norm(a.GetProperty("name").GetString()) == want);
        if (hit.ValueKind == JsonValueKind.Undefined) hit = list.FirstOrDefault();
        return hit.ValueKind == JsonValueKind.Undefined ? null : hit.GetProperty("id").GetRawText().Trim('"');
    }

    public async Task<Track?> FindTrackAsync(string artist, string title, CancellationToken ct)
    {
        var q = Uri.EscapeDataString($"artist:\"{artist}\" track:\"{title}\"");
        var root = await GetAsync($"/search?limit=5&q={q}", ct);
        string na = ItunesPreviews.Norm(artist), nt = ItunesPreviews.Norm(title);
        return root.GetProperty("data").EnumerateArray().Select(e => ParseTrack(e, Array.Empty<int>(), "search", null))
            .FirstOrDefault(t => ItunesPreviews.Norm(t.Artist).Contains(na) && ItunesPreviews.Norm(t.Title).StartsWith(nt));
    }

    internal static Track ParseTrack(JsonElement e, IEnumerable<int> genres, string source, string? seed)
    {
        var artist = e.GetProperty("artist");
        e.TryGetProperty("album", out var album);
        return new Track
        {
            Key = "dz:" + e.GetProperty("id").GetRawText().Trim('"'),
            Title = e.TryGetProperty("title_short", out var ts) && ts.GetString() is { Length: > 0 } t ? t : e.GetProperty("title").GetString() ?? "",
            Artist = artist.GetProperty("name").GetString() ?? "",
            ArtistId = artist.GetProperty("id").GetRawText().Trim('"'),
            Album = album.ValueKind == JsonValueKind.Object && album.TryGetProperty("title", out var at) ? at.GetString() ?? "" : "",
            PreviewUrl = e.TryGetProperty("preview", out var p) ? NullIfEmpty(p.GetString()) : null,
            Rank = e.TryGetProperty("rank", out var r) && r.ValueKind == JsonValueKind.Number ? r.GetInt32() : 0,
            Genres = genres.ToHashSet(),
            Source = source,
            SeedArtist = seed,
        };
    }

    static string? NullIfEmpty(string? s) => string.IsNullOrWhiteSpace(s) ? null : s;
}

/// <summary>Fallback preview source when Deezer has none. Apple's Search API: free, no key.</summary>
public sealed class ItunesPreviews
{
    readonly HttpClient _http;
    readonly Throttle _throttle = new(TimeSpan.FromMilliseconds(3100)); // Apple asks for ~20 calls/minute
    public ItunesPreviews(HttpClient http) => _http = http;

    public async Task<string?> FindAsync(string artist, string title, string country, CancellationToken ct)
    {
        await _throttle.WaitAsync(ct);
        var url = $"https://itunes.apple.com/search?media=music&entity=song&limit=8&country={Uri.EscapeDataString(country)}&term={Uri.EscapeDataString(artist + " " + title)}";
        using var doc = JsonDocument.Parse(await _http.GetStringAsync(url, ct));
        return BestMatch(doc.RootElement, artist, title);
    }

    internal static string? BestMatch(JsonElement root, string artist, string title)
    {
        string na = Norm(artist), nt = Norm(title);
        foreach (var r in root.GetProperty("results").EnumerateArray())
        {
            var ra = Norm(r.TryGetProperty("artistName", out var a) ? a.GetString() : "");
            var rt = Norm(r.TryGetProperty("trackName", out var t) ? t.GetString() : "");
            if ((ra.Contains(na) || na.Contains(ra)) && ra.Length > 0 && (rt.StartsWith(nt) || nt.StartsWith(rt)) && rt.Length > 0
                && r.TryGetProperty("previewUrl", out var p) && p.GetString() is { Length: > 0 } u)
                return u;
        }
        return null;
    }

    /// <summary>Lowercase letters/digits only, featured-artist and bracket noise removed.</summary>
    public static string Norm(string? s)
    {
        if (string.IsNullOrEmpty(s)) return "";
        s = s.ToLowerInvariant();
        foreach (var cut in new[] { " (", " [", " feat", " ft.", " - " })
        {
            var i = s.IndexOf(cut, StringComparison.Ordinal);
            if (i > 0) s = s[..i];
        }
        return new string(s.Where(char.IsLetterOrDigit).ToArray());
    }
}

/// <summary>
/// Apple's per-country, per-genre Top Songs feed (keyless legacy iTunes RSS). Gives the region's real charts
/// regardless of where the request comes from, with 30 s previews included.
/// </summary>
public sealed class AppleCharts
{
    readonly HttpClient _http;
    readonly Dictionary<string, (DateTime at, List<Track> tracks)> _cache = new();
    public AppleCharts(HttpClient http) => _http = http;

    /// <summary>Deezer genre id → Apple genre id. Unmapped genres fall back to Deezer.</summary>
    public static readonly IReadOnlyDictionary<int, int> FromDeezer = new Dictionary<int, int>
    {
        [132] = 14, [116] = 18, [152] = 21, [113] = 17, [165] = 15, [85] = 20, [106] = 7, [466] = 10, [144] = 24,
        [129] = 11, [98] = 5, [173] = 16, [464] = 1153, [169] = 15, [153] = 2, [75] = 1122, [95] = 4, [197] = 12,
        [84] = 6, [2] = 19, [16] = 19, [81] = 19,
    };

    public async Task<List<Track>> TopSongsAsync(string country, int deezerGenre, int limit, CancellationToken ct)
    {
        if (!FromDeezer.TryGetValue(deezerGenre, out var appleGenre)) return new();
        var cc = (country.Length == 2 ? country : "US").ToLowerInvariant();
        var key = $"{cc}:{appleGenre}:{limit}";
        lock (_cache)
            if (_cache.TryGetValue(key, out var hit) && DateTime.UtcNow - hit.at < TimeSpan.FromHours(6)) return hit.tracks;
        var url = $"https://itunes.apple.com/{cc}/rss/topsongs/limit={Math.Clamp(limit, 1, 100)}/genre={appleGenre}/json";
        using var doc = JsonDocument.Parse(await _http.GetStringAsync(url, ct));
        var list = Parse(doc.RootElement, deezerGenre);
        lock (_cache) _cache[key] = (DateTime.UtcNow, list);
        return list;
    }

    internal static List<Track> Parse(JsonElement root, int deezerGenre)
    {
        var result = new List<Track>();
        if (!root.TryGetProperty("feed", out var feed) || !feed.TryGetProperty("entry", out var entries)) return result;
        var items = entries.ValueKind == JsonValueKind.Array ? entries.EnumerateArray().ToList() : new List<JsonElement> { entries };
        int pos = 0;
        foreach (var e in items)
        {
            pos++;
            string? id = Str(e, "id", "attributes", "im:id");
            string? title = Str(e, "im:name", "label");
            string? artist = Str(e, "im:artist", "label");
            if (id == null || title == null || artist == null) continue;
            string? preview = null;
            if (e.TryGetProperty("link", out var links))
                foreach (var l in links.ValueKind == JsonValueKind.Array ? links.EnumerateArray().ToList() : new List<JsonElement> { links })
                    if (l.TryGetProperty("attributes", out var a) && a.TryGetProperty("href", out var h) &&
                        ((a.TryGetProperty("im:assetType", out var at) && at.GetString() == "preview") || (a.TryGetProperty("rel", out var rel) && rel.GetString() == "enclosure")))
                        preview = h.GetString();
            var artistHref = Str(e, "im:artist", "attributes", "href") ?? "";
            var artistId = artistHref.Split('?')[0].TrimEnd('/').Split('/').LastOrDefault(x => x.All(char.IsDigit) && x.Length > 0);
            var date = Str(e, "im:releaseDate", "label");
            result.Add(new Track
            {
                Key = "it:" + id,
                Title = title,
                Artist = artist,
                ArtistId = artistId != null ? "am:" + artistId : "am:" + ItunesPreviews.Norm(artist),
                Album = Str(e, "im:collection", "im:name", "label") ?? "",
                PreviewUrl = preview,
                Rank = (int)(1_000_000 / (1 + (pos - 1) * 0.05)),   // chart position → popularity (charts are popular by definition)
                Year = date is { Length: >= 4 } && int.TryParse(date[..4], out var y) ? y : null,
                Genres = new HashSet<int> { deezerGenre },
                Source = $"apple:{deezerGenre}",
            });
        }
        return result;
    }

    static string? Str(JsonElement e, params string[] path)
    {
        foreach (var p in path)
        {
            if (e.ValueKind != JsonValueKind.Object || !e.TryGetProperty(p, out e)) return null;
        }
        return e.ValueKind == JsonValueKind.String ? e.GetString() : null;
    }
}

/// <summary>
/// The live catalog: regional genre charts from Apple (falling back to Deezer), everything else from Deezer.
/// Resolves Apple artist ids to Deezer ids by name so related-artist expansion works for both.
/// </summary>
public sealed class RegionalCatalog : ICatalog, IPlaylistSource, IPlaylistSearch
{
    public Task<List<PlaylistRef>> SearchPlaylistsAsync(string query, int limit, CancellationToken ct) => _dz.SearchPlaylistsAsync(query, limit, ct);

    readonly DeezerCatalog _dz;
    readonly AppleCharts _apple;
    readonly System.Collections.Concurrent.ConcurrentDictionary<string, string?> _artistIds = new();
    public string? LastWarning { get; private set; }

    public RegionalCatalog(DeezerCatalog dz, AppleCharts apple) { _dz = dz; _apple = apple; }

    public Task<List<Genre>> GenresAsync(CancellationToken ct) => _dz.GenresAsync(ct);

    public async Task<List<Track>> GenreChartAsync(int genreId, int limit, string country, CancellationToken ct)
    {
        if (AppleCharts.FromDeezer.ContainsKey(genreId))
        {
            try
            {
                var list = await _apple.TopSongsAsync(country, genreId, limit, ct);
                if (list.Count > 0) return list;
                LastWarning = $"No {country} chart for genre {genreId}; used Deezer";
            }
            catch (Exception ex) when (ex is HttpRequestException or JsonException or TaskCanceledException && !ct.IsCancellationRequested)
            { LastWarning = $"Apple charts unavailable ({ex.Message}); used Deezer"; }
        }
        return await _dz.GenreChartAsync(genreId, limit, country, ct);
    }

    async Task<string?> DeezerArtist(string id, string name, CancellationToken ct)
    {
        if (!id.StartsWith("am:")) return id;
        var key = ItunesPreviews.Norm(name);
        if (_artistIds.TryGetValue(key, out var known)) return known;
        var found = await _dz.FindArtistIdAsync(name, ct);
        _artistIds[key] = found;
        return found;
    }

    public async Task<List<ArtistRef>> RelatedArtistsAsync(string artistId, string artistName, CancellationToken ct) =>
        await DeezerArtist(artistId, artistName, ct) is { } id ? await _dz.RelatedArtistsAsync(id, artistName, ct) : new();

    public async Task<List<Track>> ArtistTopAsync(string artistId, string artistName, int limit, IEnumerable<int> genreHint, string? seedArtist, CancellationToken ct) =>
        await DeezerArtist(artistId, artistName, ct) is { } id ? await _dz.ArtistTopAsync(id, artistName, limit, genreHint, seedArtist, ct) : new();

    public async Task<List<PlaylistRef>> ArtistPlaylistsAsync(string artistId, string artistName, int limit, CancellationToken ct) =>
        await DeezerArtist(artistId, artistName, ct) is { } id ? await _dz.ArtistPlaylistsAsync(id, limit, ct) : new();

    public Task<List<Track>> PlaylistTracksAsync(string playlistId, int limit, IEnumerable<int> genreHint, string? seedArtist, CancellationToken ct) =>
        _dz.PlaylistTracksAsync(playlistId, limit, genreHint, seedArtist, ct);

    /// <summary>Apple tracks keep Apple's preview (it doesn't expire); Deezer supplies the ISRC for the Amazon export.</summary>
    public async Task<Track?> RefreshAsync(Track t, CancellationToken ct)
    {
        if (t.Key.StartsWith("dz:")) return await _dz.RefreshAsync(t, ct);
        var hit = await _dz.FindTrackAsync(t.Artist, t.Title, ct);
        if (hit == null) return t;
        var fresh = await _dz.RefreshAsync(hit, ct);
        return t with { Isrc = fresh?.Isrc ?? t.Isrc, Year = t.Year ?? fresh?.Year };
    }
}
