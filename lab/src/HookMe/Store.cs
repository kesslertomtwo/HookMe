using System.Text.Json;
using System.Text.Json.Serialization;

namespace HookMe;

public sealed class ClipEntry
{
    public required string TrackKey { get; init; }
    public required string FileName { get; init; }
    public long Bytes { get; init; }
    public DateTimeOffset AddedAt { get; init; } = DateTimeOffset.UtcNow;
    public DateTimeOffset LastUsed { get; set; } = DateTimeOffset.UtcNow;
    public double? BestOffsetSec { get; set; }   // chosen by the browser's energy analysis, reused next time
}

/// <summary>
/// Plain JSON files under one data folder, written atomically. Enough for a personal tool;
/// for the product version, replace with SQLite/Postgres behind the same methods.
/// </summary>
public sealed class AppStore
{
    public string DataDir { get; }
    public string ClipDir => Path.Combine(DataDir, "clips");
    readonly object _lock = new();

    public static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web)
    {
        WriteIndented = false,
        Converters = { new JsonStringEnumConverter() },
    };

    public AppStore(string dataDir)
    {
        DataDir = dataDir;
        Directory.CreateDirectory(DataDir);
        Directory.CreateDirectory(ClipDir);
        Profiles = Load<List<Profile>>("profiles") ?? new();
        if (Profiles.Count == 0) Profiles.Add(new Profile { Id = "me", Name = "Me" });
        Tracks = Load<Dictionary<string, Track>>("tracks") ?? new();
        Clips = Load<Dictionary<string, ClipEntry>>("clips") ?? new();
        Runs = Load<List<RunRecord>>("runs") ?? new();
        YouTubeMatches = Load<Dictionary<string, string>>("yt-matches") ?? new();
        HookMarks = Load<Dictionary<string, List<HookMark>>>("hook-marks") ?? new();
        Pairs = Load<Dictionary<string, List<PairPoint>>>("pairs") ?? new();
        ArtistContext = Load<Dictionary<string, ArtistCtx>>("artist-context") ?? new();
        AudioStats = Load<FeatureStats>("audio-stats") ?? new FeatureStats { Version = AudioDescriptor.Version };
        if (AudioStats.Version != AudioDescriptor.Version) AudioStats = new FeatureStats { Version = AudioDescriptor.Version };
    }

    public FeatureStats AudioStats { get; private set; }
    public Dictionary<string, ArtistCtx> ArtistContext { get; }   // artistKey -> crowd signals
    /// <summary>Per-dimension fingerprint weights from calibration (null = equal weights).</summary>
    public double[]? AudioWeights { get; set; }

    /// <summary>Stores a fingerprint for a track (once per track and version) and updates the running statistics.</summary>
    public bool SetAudio(string key, float[] v) => Locked(() =>
    {
        if (!AudioDescriptor.Valid(v) || !Tracks.TryGetValue(key, out var t)) return false;
        bool first = t.Audio == null || t.AudioVersion != AudioDescriptor.Version;
        t.Audio = v; t.AudioVersion = AudioDescriptor.Version;
        if (first) AudioStats.Add(v);
        return true;
    });

    public List<Profile> Profiles { get; }
    public Dictionary<string, Track> Tracks { get; }
    public Dictionary<string, ClipEntry> Clips { get; }
    public List<RunRecord> Runs { get; }
    public Dictionary<string, string> YouTubeMatches { get; }   // trackKey -> videoId ("" = searched, none found)
    public Dictionary<string, List<HookMark>> HookMarks { get; }  // trackKey -> where listeners got hooked
    public Dictionary<string, List<PairPoint>> Pairs { get; }       // "a|b" -> match history of two listeners
    readonly Dictionary<string, PreferenceModel> _models = new();

    /// <summary>Every mutation of shared state goes through here so the prefetcher and requests don't collide.</summary>
    public T Locked<T>(Func<T> f) { lock (_lock) return f(); }
    public void Locked(Action f) { lock (_lock) f(); }

    public PreferenceModel Model(string profileId)
    {
        lock (_lock)
        {
            if (!_models.TryGetValue(profileId, out var m))
            {
                _models[profileId] = m = Load<PreferenceModel>($"model-{Safe(profileId)}") ?? new() { ArtistKeysV2 = true };
                m.MigrateArtistKeys();
            }
            return m;
        }
    }

    public Profile Profile(string id) => Locked(() => Profiles.FirstOrDefault(p => p.Id == id)
        ?? throw new KeyNotFoundException($"Unknown profile '{id}'"));

    public void SaveAll()
    {
        lock (_lock)
        {
            Save("profiles", Profiles);
            Save("tracks", Tracks);
            Save("clips", Clips);
            Save("runs", Runs);
            Save("yt-matches", YouTubeMatches);
            Save("hook-marks", HookMarks);
            Save("pairs", Pairs);
            Save("audio-stats", AudioStats);
            Save("artist-context", ArtistContext);
            foreach (var (id, m) in _models) Save($"model-{Safe(id)}", m);
        }
    }

    public T? Load<T>(string name)
    {
        var path = Path.Combine(DataDir, name + ".json");
        if (!File.Exists(path)) return default;
        try { return JsonSerializer.Deserialize<T>(File.ReadAllText(path), Json); }
        catch (JsonException)
        {
            // Keep the damaged file for inspection instead of silently overwriting it.
            File.Copy(path, path + $".corrupt-{DateTime.UtcNow:yyyyMMddHHmmss}", true);
            return default;
        }
    }

    public void Save<T>(string name, T value)
    {
        var path = Path.Combine(DataDir, name + ".json");
        var tmp = path + ".tmp";
        File.WriteAllText(tmp, JsonSerializer.Serialize(value, Json));
        File.Move(tmp, path, overwrite: true);
    }

    static string Safe(string s) => string.Concat(s.Where(c => char.IsLetterOrDigit(c) || c is '-' or '_'));
}

public static class Maintenance
{
    const string RegionFlag = "upgrade-region-v1.flag";

    /// <summary>
    /// One-time upgrade: before the Music region setting, Deezer genre charts followed the internet connection's
    /// country. Drop the not-yet-judged tracks (and clips) that came from those charts so the region takes effect now.
    /// </summary>
    public static int PurgeIpCharts(AppStore store, ClipCache cache)
    {
        var flag = Path.Combine(store.DataDir, RegionFlag);
        if (File.Exists(flag)) return 0;
        var seen = store.Profiles.SelectMany(p => store.Model(p.Id).Seen).ToHashSet();
        var victims = store.Locked(() =>
        {
            var keep = store.Runs.SelectMany(r => r.Playlist.Select(i => i.Track.Key)).ToHashSet();
            return store.Tracks.Values.Where(t => t.Source.StartsWith("chart:") && !seen.Contains(t.Key) && !keep.Contains(t.Key))
                .Select(t => t.Key).ToList();
        });
        foreach (var k in victims) { cache.Remove(k); store.Locked(() => store.Tracks.Remove(k)); }
        store.SaveAll();
        File.WriteAllText(flag, DateTimeOffset.UtcNow.ToString("o"));
        return victims.Count;
    }
}

public static class AppPaths
{
    /// <summary>
    /// %LOCALAPPDATA%\HookMe (or HookMe-demo). The app was called GutCheck until v0.3: if only the old folder
    /// exists, it's moved so votes, history, cache and the YouTube sign-in carry over.
    /// </summary>
    public static string DataDir(string localAppData, bool demo)
    {
        var dir = Path.Combine(localAppData, demo ? "HookMe-demo" : "HookMe");
        var old = Path.Combine(localAppData, demo ? "GutCheck-demo" : "GutCheck");
        if (!Directory.Exists(dir) && Directory.Exists(old))
        {
            try { Directory.Move(old, dir); }
            catch (IOException) { return old; }   // e.g. an old instance still running: keep using the old folder this time
        }
        return dir;
    }
}
