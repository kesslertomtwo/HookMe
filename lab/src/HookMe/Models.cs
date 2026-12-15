using System.Text.Json.Serialization;

namespace HookMe;

/// <summary>One playable track. Key is "dz:{id}" (Deezer) or "it:{id}" (iTunes).</summary>
public sealed record Track
{
    public required string Key { get; init; }
    public required string Title { get; init; }
    public required string Artist { get; init; }
    public string ArtistId { get; init; } = "";
    public string Album { get; init; } = "";
    public string? Isrc { get; set; }
    public string? PreviewUrl { get; set; }
    public int Rank { get; init; }              // Deezer rank (0..~1,000,000); 0 = unknown
    public int? Year { get; init; }
    public HashSet<int> Genres { get; init; } = new();
    public string Source { get; init; } = "";   // "chart:152", "related:1234", ...
    public string? SeedArtist { get; init; }    // artist that led us here (for "why")
    /// <summary>Sound fingerprint from the browser (AudioDescriptor layout), raw (not standardized).</summary>
    public float[]? Audio { get; set; }
    public int AudioVersion { get; set; }

    /// <summary>Source-independent artist identity (Apple and Deezer ids differ for the same artist).</summary>
    [JsonIgnore] public string ArtistKey => _artistKey ??= ItunesPreviews.Norm(Artist) is { Length: > 0 } k ? k : ArtistId;
    string? _artistKey;

    /// <summary>Best guess from title + album; "?" when the text doesn't say.</summary>
    [JsonIgnore] public string Language => _lang ??= Lang.Detect(Title, Album);
    string? _lang;

    /// <summary>0 = obscure, 1 = superstar. Log-scaled so the long tail is usable.</summary>
    public double Popularity => Rank <= 0 ? 0.5 : Math.Clamp(Math.Log10(Rank + 1) / 6.0, 0, 1);
}

/// <summary>Hooked = "this exact moment got me" (double-tap): a super-love that also marks where the hook is.</summary>
public enum Vote { Love, Keep, NotThis, KillGenre, Skip, Hooked }

/// <summary>What the browser played: where in the clip, which picker chose it, that window's features, replays.</summary>
public sealed record PlayInfo(double? Offset = null, string? Picker = null, Dictionary<string, double>? Features = null, int Replays = 0);

/// <summary>Someone's "hooked me" on a track: a position in seconds, never audio, so it can be shared.</summary>
public sealed record HookMark(string ProfileId, double OffsetSec, DateTimeOffset At);

public enum Mood { Any, LowDark, LowBright, HighDark, HighBright }

public sealed class Settings
{
    public double SampleSeconds { get; set; } = 4;
    public double BudgetMinutes { get; set; } = 2.5;   // ≈ 32 four-second samples
    public int PlaylistLength { get; set; } = 30;
    /// <summary>0 = Familiar, 1 = Adventurous.</summary>
    public double Adventure { get; set; } = 0.35;
    /// <summary>0 = Indie, 1 = Superstar.</summary>
    public double Popularity { get; set; } = 0.5;
    /// <summary>0 = One lane, 1 = All over the map.</summary>
    public double Range { get; set; } = 0.5;
    public bool Blind { get; set; } = true;
    /// <summary>Play half the samples with the old loudness picker so the new hook finder can prove itself.</summary>
    public bool CompareHookFinders { get; set; } = true;
    /// <summary>"taste" = taste-map algorithm (sound fingerprint + Gaussian process); "classic" = the original.</summary>
    public string Algorithm { get; set; } = "taste";
    public List<int> LovedGenres { get; set; } = new();
    public List<int> HatedGenres { get; set; } = new();
    /// <summary>Music region: whose charts seed discovery (not where your internet connection is).</summary>
    public string Country { get; set; } = "US";
    /// <summary>Allowed languages (codes from Lang.Known). Empty = any.</summary>
    public List<string> Languages { get; set; } = new();
    public bool AllowUnknownLanguage { get; set; } = true;
    public int CacheCapMb { get; set; } = 250;
}

public sealed class Profile
{
    public required string Id { get; init; }
    public required string Name { get; set; }
    public Settings Settings { get; set; } = new();
    /// <summary>Running average decision time (ms after clip start), used to size sessions.</summary>
    public double AvgDecisionMs { get; set; } = 1500;
    public int Runs { get; set; }
}

public sealed record VoteRecord(string TrackKey, string ProfileId, Vote Vote, int ReactionMs, DateTimeOffset At, PlayInfo? Play = null);

public sealed record PlaylistItem(Track Track, double Score, string Why);

public sealed class RunRecord
{
    public required string Id { get; init; }
    public required List<string> ProfileIds { get; init; }
    public Mood Mood { get; init; }
    public DateTimeOffset StartedAt { get; init; }
    public DateTimeOffset? FinishedAt { get; set; }
    public List<VoteRecord> Votes { get; init; } = new();
    public List<PlaylistItem> Playlist { get; set; } = new();
    public string? YouTubePlaylistUrl { get; set; }
    public RunFeedback? Feedback { get; set; }
}

public sealed record Genre(int Id, string Name);
