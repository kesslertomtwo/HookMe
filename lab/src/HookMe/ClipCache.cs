namespace HookMe;

/// <summary>30-second preview clips on local disk, so the next sample starts instantly.</summary>
public sealed class ClipCache
{
    const long MaxClipBytes = 3_000_000;
    readonly AppStore _store;
    readonly HttpClient _http;
    readonly ICatalog _cat;
    readonly ItunesPreviews? _itunes;

    public ClipCache(AppStore store, HttpClient http, ICatalog cat, ItunesPreviews? itunes)
    { _store = store; _http = http; _cat = cat; _itunes = itunes; }

    public bool Has(string key) => _store.Locked(() => _store.Clips.ContainsKey(key));

    public string? PathFor(string key) => _store.Locked(() =>
    {
        if (!_store.Clips.TryGetValue(key, out var c)) return null;
        c.LastUsed = DateTimeOffset.UtcNow;
        var p = Path.Combine(_store.ClipDir, c.FileName);
        return File.Exists(p) ? p : null;
    });

    /// <summary>Downloads the clip if missing. Deezer preview links expire, so a 403 triggers one refresh.</summary>
    public async Task<bool> EnsureAsync(Track t, string country, CancellationToken ct)
    {
        if (Has(t.Key)) return true;
        var url = t.PreviewUrl;
        for (int attempt = 0; attempt < 2; attempt++)
        {
            if (url == null && attempt == 0 && await _cat.RefreshAsync(t, ct) is { } fresh) { Remember(fresh); url = fresh.PreviewUrl; }
            if (url == null && _itunes != null) { try { url = await _itunes.FindAsync(t.Artist, t.Title, country, ct); } catch (HttpRequestException) { } }
            if (url == null) return false;
            using var resp = await _http.GetAsync(url, HttpCompletionOption.ResponseHeadersRead, ct);
            if ((int)resp.StatusCode is 403 or 410 && attempt == 0)
            {
                url = (await _cat.RefreshAsync(t, ct))?.PreviewUrl;
                continue;
            }
            if (!resp.IsSuccessStatusCode) return false;
            var bytes = await resp.Content.ReadAsByteArrayAsync(ct);
            if (bytes.Length == 0 || bytes.Length > MaxClipBytes) return false;
            var ext = ExtensionFor(resp.Content.Headers.ContentType?.MediaType, url);
            var file = SafeName(t.Key) + ext;
            await File.WriteAllBytesAsync(Path.Combine(_store.ClipDir, file), bytes, ct);
            _store.Locked(() => _store.Clips[t.Key] = new ClipEntry { TrackKey = t.Key, FileName = file, Bytes = bytes.Length });
            return true;
        }
        return false;
    }

    void Remember(Track fresh) => _store.Locked(() =>
    {
        if (_store.Tracks.TryGetValue(fresh.Key, out var old)) fresh.Genres.UnionWith(old.Genres);
        _store.Tracks[fresh.Key] = fresh;
    });

    public void Remove(string key) => _store.Locked(() =>
    {
        if (!_store.Clips.Remove(key, out var c)) return;
        try { File.Delete(Path.Combine(_store.ClipDir, c.FileName)); } catch (IOException) { }
    });

    public void SetOffset(string key, double offset) => _store.Locked(() =>
    {
        if (_store.Clips.TryGetValue(key, out var c)) c.BestOffsetSec = Math.Max(0, offset);
    });

    public (int count, long bytes) Stats() => _store.Locked(() => (_store.Clips.Count, _store.Clips.Values.Sum(c => c.Bytes)));

    /// <summary>Drops unwanted clips first (rejected track, disliked genre), then least-recently-used until under the cap.</summary>
    public int Evict(long capBytes, Func<string, bool> unwanted, IReadOnlySet<string>? keep = null)
    {
        var victims = _store.Locked(() => ChooseEvictions(_store.Clips.Values.Where(c => keep == null || !keep.Contains(c.TrackKey)).ToList(), capBytes, unwanted));
        foreach (var k in victims) Remove(k);
        return victims.Count;
    }

    internal static List<string> ChooseEvictions(IReadOnlyCollection<ClipEntry> entries, long capBytes, Func<string, bool> unwanted)
    {
        var victims = entries.Where(e => unwanted(e.TrackKey)).Select(e => e.TrackKey).ToList();
        long total = entries.Where(e => !victims.Contains(e.TrackKey)).Sum(e => e.Bytes);
        foreach (var e in entries.Where(e => !victims.Contains(e.TrackKey)).OrderBy(e => e.LastUsed))
        {
            if (total <= capBytes) break;
            victims.Add(e.TrackKey);
            total -= e.Bytes;
        }
        return victims;
    }

    internal static string ExtensionFor(string? mediaType, string url) => mediaType switch
    {
        "audio/mpeg" or "audio/mp3" => ".mp3",
        "audio/mp4" or "audio/x-m4a" or "audio/aac" => ".m4a",
        "audio/wav" or "audio/x-wav" or "audio/wave" => ".wav",
        _ => url.Contains(".m4a", StringComparison.OrdinalIgnoreCase) ? ".m4a" : ".mp3",
    };

    internal static string SafeName(string key) => string.Concat(key.Select(c => char.IsLetterOrDigit(c) ? c : '_'));
}
