namespace HookMe;

/// <summary>
/// Offline catalog for trying the app without network (run with --demo): synthetic artists and genres,
/// and "previews" that are generated tones served by this app at /demo-audio/{key}.wav.
/// </summary>
public sealed class DemoCatalog : ICatalog, IPlaylistSource, IPlaylistSearch
{
    public Task<List<PlaylistRef>> SearchPlaylistsAsync(string query, int limit, CancellationToken ct)
    {
        int g = G[Math.Abs(query.GetHashCode()) % G.Length].Id;
        return Task.FromResult(new List<PlaylistRef> { new($"{g}-all", query) });
    }

    public Task<List<PlaylistRef>> ArtistPlaylistsAsync(string artistId, string artistName, int limit, CancellationToken ct)
    {
        var parts = artistId.Split('-');
        if (parts.Length != 2 || !int.TryParse(parts[0], out var g) || !int.TryParse(parts[1], out var n)) return Task.FromResult(new List<PlaylistRef>());
        return Task.FromResult(new List<PlaylistRef> { new($"{g}-pair{n / 2}", "Late night mix"), new($"{g}-all", "Best of the genre") });
    }

    public Task<List<Track>> PlaylistTracksAsync(string playlistId, int limit, IEnumerable<int> genreHint, string? seed, CancellationToken ct)
    {
        var parts = playlistId.Split('-');
        int g = int.Parse(parts[0]);
        var artists = parts[1].StartsWith("pair") ? new[] { int.Parse(parts[1][4..]) * 2, int.Parse(parts[1][4..]) * 2 + 1 } : Enumerable.Range(0, 10).ToArray();
        return Task.FromResult(artists.SelectMany(a => Enumerable.Range(200, 3).Select(i => Make(g, a % 10, i) with { SeedArtist = seed })).Take(limit).ToList());
    }

    readonly string _baseUrl;
    static readonly Genre[] G =
    {
        new(132, "Pop"), new(152, "Rock"), new(116, "Rap/Hip Hop"), new(113, "Dance"), new(129, "Jazz"),
        new(98, "Classical"), new(84, "Country"), new(464, "Metal"), new(81, "Indian Music"), new(165, "R&B"),
    };
    public DemoCatalog(string baseUrl) => _baseUrl = baseUrl.TrimEnd('/');

    public Task<List<Genre>> GenresAsync(CancellationToken ct) => Task.FromResult(G.ToList());

    public Task<List<Track>> GenreChartAsync(int genreId, int limit, string country, CancellationToken ct) =>
        Task.FromResult(Enumerable.Range(0, Math.Min(limit, 40)).Select(i => Make(genreId, i % 10, i)).ToList());

    public Task<List<ArtistRef>> RelatedArtistsAsync(string artistId, string artistName, CancellationToken ct)
    {
        var parts = artistId.Split('-');     // "{genre}-{n}"
        if (parts.Length != 2 || !int.TryParse(parts[0], out var g) || !int.TryParse(parts[1], out var n)) return Task.FromResult(new List<ArtistRef>());
        return Task.FromResult(Enumerable.Range(1, 5).Select(d => new ArtistRef($"{g}-{(n + d) % 10}", ArtistName(g, (n + d) % 10), Fans(n + d))).ToList());
    }

    public Task<List<Track>> ArtistTopAsync(string artistId, string artistName, int limit, IEnumerable<int> genreHint, string? seed, CancellationToken ct)
    {
        var parts = artistId.Split('-');
        if (parts.Length != 2 || !int.TryParse(parts[0], out var g) || !int.TryParse(parts[1], out var n)) return Task.FromResult(new List<Track>());
        return Task.FromResult(Enumerable.Range(100, limit).Select(i => Make(g, n, i) with { SeedArtist = seed, Source = $"artist:{artistId}" }).ToList());
    }

    public Task<Track?> RefreshAsync(Track t, CancellationToken ct) =>
        Task.FromResult<Track?>(t with { PreviewUrl = $"{_baseUrl}/demo-audio/{Uri.EscapeDataString(t.Key)}.wav", Isrc = "DEMO" + Math.Abs(t.Key.GetHashCode() % 100000000).ToString("D8") });

    Track Make(int g, int artist, int i) => new()
    {
        Key = $"demo:{g}-{artist}-{i}",
        Title = $"{Words[(g + i) % Words.Length]} {Words[(artist * 7 + i * 3) % Words.Length]}",
        Artist = ArtistName(g, artist),
        ArtistId = $"{g}-{artist}",
        Album = "Demo Sessions",
        PreviewUrl = $"{_baseUrl}/demo-audio/{Uri.EscapeDataString($"demo:{g}-{artist}-{i}")}.wav",
        Rank = (int)Math.Pow(10, 2 + (artist % 5)),
        Year = 1970 + (artist * 13 + i) % 55,
        Genres = new HashSet<int> { g },
        Source = $"chart:{g}",
    };

    static int Fans(int n) => (int)Math.Pow(10, 2 + n % 5);
    static string ArtistName(int g, int n) => $"{G.First(x => x.Id == g).Name.Split('/')[0]} Act {(char)('A' + n)}";
    static readonly string[] Words = { "Neon", "River", "Static", "Velvet", "Ghost", "Summer", "Engine", "Paper", "Glass", "Orbit", "Copper", "Midnight", "Signal", "Harbor", "Fever" };

    /// <summary>30 s of 8 kHz mono tone whose pitch follows the genre and whose loudness swells mid-clip, like a chorus.</summary>
    public static byte[] Wav(string key)
    {
        const int rate = 8000, secs = 30;
        int seed = Math.Abs(key.GetHashCode());
        double f0 = 110 + seed % 330, peak = 8 + seed % 14;
        var pcm = new short[rate * secs];
        for (int i = 0; i < pcm.Length; i++)
        {
            double t = (double)i / rate;
            double env = 0.25 + 0.75 * Math.Exp(-Math.Pow((t - peak) / 3.5, 2));
            double beat = 0.6 + 0.4 * (Math.Sin(2 * Math.PI * 2 * t) > 0 ? 1 : 0);
            pcm[i] = (short)(9000 * env * beat * (Math.Sin(2 * Math.PI * f0 * t) + 0.4 * Math.Sin(2 * Math.PI * f0 * 1.5 * t)) / 1.4);
        }
        using var ms = new MemoryStream();
        using var w = new BinaryWriter(ms);
        w.Write("RIFF"u8); w.Write(36 + pcm.Length * 2); w.Write("WAVEfmt "u8); w.Write(16); w.Write((short)1); w.Write((short)1);
        w.Write(rate); w.Write(rate * 2); w.Write((short)2); w.Write((short)16); w.Write("data"u8); w.Write(pcm.Length * 2);
        foreach (var s in pcm) w.Write(s);
        w.Flush();
        return ms.ToArray();
    }
}
