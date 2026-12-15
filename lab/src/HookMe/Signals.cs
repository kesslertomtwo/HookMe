using System.Text.Json;

namespace HookMe;

/// <summary>
/// What the crowd says about an artist, as a sparse feature vector:
///   pl:{id}  – a public playlist the artist appears in (Deezer). Two artists sharing many playlists = people
///              file them together. This is the main "tastes that cluster" signal.
///   w:{word} – words from those playlists' titles ("chill", "workout", "indie"…), lightly weighted.
///   ar:{key} – Last.fm similar artists (listening data), weighted by match; the artist itself included.
///   tag:{t}  – Last.fm community tags.
/// Cosine similarity of two artists' vectors is the "crowd" part of the taste-map kernel.
/// </summary>
public sealed class ArtistCtx
{
    public Dictionary<string, float> F { get; set; } = new();
    public DateTimeOffset Fetched { get; set; }
    public string Sources { get; set; } = "";
}

public sealed record PlaylistRef(string Id, string Title);

/// <summary>Public playlists featuring an artist, and a playlist's tracks.</summary>
public interface IPlaylistSource
{
    Task<List<PlaylistRef>> ArtistPlaylistsAsync(string artistId, string artistName, int limit, CancellationToken ct);
    Task<List<Track>> PlaylistTracksAsync(string playlistId, int limit, IEnumerable<int> genreHint, string? seedArtist, CancellationToken ct);
}

/// <summary>Optional Last.fm source (free key in data\lastfm-key.txt or HOOKME_LASTFM_KEY).</summary>
public sealed class LastFm
{
    readonly HttpClient _http;
    readonly string _key;
    readonly Throttle _throttle = new(TimeSpan.FromMilliseconds(220));   // Last.fm asks for ≤ 5 requests/s
    public LastFm(HttpClient http, string key) { _http = http; _key = key; }

    public static LastFm? FromConfig(HttpClient http, string dataDir)
    {
        var key = Environment.GetEnvironmentVariable("HOOKME_LASTFM_KEY");
        var path = Path.Combine(dataDir, "lastfm-key.txt");
        if (string.IsNullOrWhiteSpace(key) && File.Exists(path)) key = File.ReadAllText(path).Trim();
        return string.IsNullOrWhiteSpace(key) ? null : new LastFm(http, key);
    }

    async Task<JsonElement> Get(string method, string artist, CancellationToken ct)
    {
        await _throttle.WaitAsync(ct);
        var url = $"https://ws.audioscrobbler.com/2.0/?method={method}&artist={Uri.EscapeDataString(artist)}&autocorrect=1&limit=50&api_key={Uri.EscapeDataString(_key)}&format=json";
        using var doc = JsonDocument.Parse(await _http.GetStringAsync(url, ct));
        return doc.RootElement.Clone();
    }

    public async Task<List<(string name, double match)>> SimilarAsync(string artist, CancellationToken ct) =>
        ParseSimilar(await Get("artist.getsimilar", artist, ct));

    public async Task<List<(string tag, double weight)>> TagsAsync(string artist, CancellationToken ct) =>
        ParseTags(await Get("artist.gettoptags", artist, ct));

    internal static List<(string, double)> ParseSimilar(JsonElement root) =>
        root.TryGetProperty("similarartists", out var s) && s.TryGetProperty("artist", out var arr) && arr.ValueKind == JsonValueKind.Array
            ? arr.EnumerateArray().Select(a => (a.GetProperty("name").GetString() ?? "",
                double.TryParse(a.TryGetProperty("match", out var m) ? m.ToString() : "0", System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out var x) ? x : 0))
              .Where(a => a.Item1.Length > 0).ToList()
            : new();

    internal static List<(string, double)> ParseTags(JsonElement root) =>
        root.TryGetProperty("toptags", out var t) && t.TryGetProperty("tag", out var arr) && arr.ValueKind == JsonValueKind.Array
            ? arr.EnumerateArray().Take(15).Select(a => ((a.GetProperty("name").GetString() ?? "").ToLowerInvariant(),
                a.TryGetProperty("count", out var c) && c.TryGetInt32(out var n) ? n / 100.0 : 0.5))
              .Where(a => a.Item1.Length > 0 && a.Item2 > 0.05).ToList()
            : new();
}

public sealed class ContextSignals
{
    static readonly HashSet<string> Stop = new(StringComparer.OrdinalIgnoreCase)
    { "the", "a", "an", "and", "of", "to", "in", "for", "my", "best", "top", "hits", "music", "playlist", "songs", "mix", "de", "la", "el", "los", "las", "y", "-", "&", "2023", "2024", "2025", "2026" };

    readonly AppStore _store;
    readonly IPlaylistSource? _playlists;
    readonly LastFm? _lastfm;
    public string? LastError { get; private set; }

    public ContextSignals(AppStore store, IPlaylistSource? playlists, LastFm? lastfm) { _store = store; _playlists = playlists; _lastfm = lastfm; }

    public bool Enabled => _playlists != null || _lastfm != null;

    /// <summary>Fetches crowd context for artists that don't have it (or whose copy is over 30 days old).</summary>
    public async Task<int> EnrichAsync(IEnumerable<(string key, string id, string name)> artists, int max, CancellationToken ct)
    {
        int done = 0;
        foreach (var (key, id, name) in artists.DistinctBy(a => a.key))
        {
            if (done >= max) break;
            var have = _store.Locked(() => _store.ArtistContext.GetValueOrDefault(key));
            if (have != null && DateTimeOffset.UtcNow - have.Fetched < TimeSpan.FromDays(30)) continue;
            var ctx = new ArtistCtx { Fetched = DateTimeOffset.UtcNow };
            var sources = new List<string>();
            try
            {
                if (_playlists != null)
                {
                    foreach (var p in await _playlists.ArtistPlaylistsAsync(id, name, 25, ct))
                    {
                        ctx.F["pl:" + p.Id] = 1;
                        foreach (var w in Words(p.Title)) ctx.F["w:" + w] = Math.Min(1f, ctx.F.GetValueOrDefault("w:" + w) + 0.3f);
                    }
                    sources.Add("playlists");
                }
                if (_lastfm != null)
                {
                    ctx.F["ar:" + key] = 1;
                    foreach (var (n, m) in await _lastfm.SimilarAsync(name, ct)) ctx.F["ar:" + ItunesPreviews.Norm(n)] = (float)m;
                    foreach (var (t, wgt) in await _lastfm.TagsAsync(name, ct)) ctx.F["tag:" + t] = (float)wgt;
                    sources.Add("lastfm");
                }
            }
            catch (Exception ex) when (ex is HttpRequestException or JsonException or KeyNotFoundException) { LastError = ex.Message; continue; }
            ctx.Sources = string.Join(",", sources);
            _store.Locked(() => _store.ArtistContext[key] = ctx);
            done++;
        }
        return done;
    }

    internal static IEnumerable<string> Words(string title) =>
        title.ToLowerInvariant().Split(new[] { ' ', ',', '.', '!', '|', '/', '(', ')', '[', ']', ':', '#', '"', '\'' }, StringSplitOptions.RemoveEmptyEntries)
            .Where(w => w.Length >= 3 && !Stop.Contains(w) && !w.All(char.IsDigit)).Distinct();

    /// <summary>
    /// "Often playlisted with X": tracks from public playlists that feature a liked artist. Only takes playlists
    /// whose tracks we haven't fetched yet.
    /// </summary>
    public async Task<List<Track>> PlaylistNeighborsAsync(string artistKey, string artistName, IEnumerable<int> genres, int playlists, CancellationToken ct)
    {
        if (_playlists == null) return new();
        var ids = _store.Locked(() => _store.ArtistContext.GetValueOrDefault(artistKey)?.F.Keys.Where(k => k.StartsWith("pl:")).Select(k => k[3..]).Take(playlists).ToList()) ?? new();
        var result = new List<Track>();
        foreach (var id in ids)
        {
            try { result.AddRange((await _playlists.PlaylistTracksAsync(id, 40, genres, artistName, ct)).Select(t => t with { Source = "playlist:" + id })); }
            catch (HttpRequestException) { }
        }
        return result;
    }

    /// <summary>Unit-length vector for the kernel (cosine = dot product).</summary>
    public static IReadOnlyDictionary<string, double>? Normalized(ArtistCtx? c)
    {
        if (c == null || c.F.Count == 0) return null;
        double norm = Math.Sqrt(c.F.Values.Sum(v => (double)v * v));
        return norm == 0 ? null : c.F.ToDictionary(kv => kv.Key, kv => kv.Value / norm);
    }

    public static double Cosine(IReadOnlyDictionary<string, double> a, IReadOnlyDictionary<string, double> b)
    {
        if (a.Count > b.Count) (a, b) = (b, a);
        double s = 0;
        foreach (var (k, v) in a) if (b.TryGetValue(k, out var w)) s += v * w;
        return s;
    }
}
