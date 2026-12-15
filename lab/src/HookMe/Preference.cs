namespace HookMe;

/// <summary>Beta(A,B) belief that the user likes things carrying a feature. Starts uninformed at (1,1).</summary>
public sealed class BetaStat
{
    public double A { get; set; } = 1;
    public double B { get; set; } = 1;
    public double Mean => A / (A + B);
    public double Evidence => A + B - 2;
}

/// <summary>
/// Learned taste for one profile. Features: g:{genreId}, a:{artistKey}, p:{popBucket}, e:{decade}, l:{language}.
/// Stats are kept globally ("*") and per mood, so "late-night dark" taste doesn't pollute "workout" taste.
/// </summary>
public sealed class PreferenceModel
{
    public const string Global = "*";
    public Dictionary<string, Dictionary<string, BetaStat>> Contexts { get; set; } = new();
    public HashSet<string> Rejected { get; set; } = new();   // tracks voted NotThis / KillGenre
    public HashSet<string> Loved { get; set; } = new();
    public HashSet<string> Kept { get; set; } = new();
    public HashSet<string> Seen { get; set; } = new();       // already sampled: never sampled again
    public HashSet<string> HookedTracks { get; set; } = new();
    public HookTuning Hook { get; set; } = new();
    public Dictionary<string, string> ArtistNames { get; set; } = new();   // artistKey -> display name
    public Dictionary<string, string> ArtistIds { get; set; } = new();     // artistKey -> catalog id (Deezer id or "am:..." Apple id)
    public bool ArtistKeysV2 { get; set; }                                 // false = file predates name-based artist keys

    public static IEnumerable<string> Features(Track t)
    {
        foreach (var g in t.Genres) yield return $"g:{g}";
        if (!string.IsNullOrEmpty(t.ArtistKey)) yield return $"a:{t.ArtistKey}";
        yield return $"p:{PopBucket(t.Popularity)}";
        if (t.Year is int y) yield return $"e:{y / 10 * 10}";
        if (t.Language != Lang.Unknown) yield return $"l:{t.Language}";
    }

    public static int PopBucket(double popularity) => Math.Clamp((int)(popularity * 5), 0, 4);

    /// <summary>Fast answers carry more weight: a thumbs-up a quarter of the way into the clip is a gut call.</summary>
    public static double ReactionWeight(int reactionMs, double sampleMs)
    {
        if (reactionMs <= 0 || sampleMs <= 0) return 1.0;
        var f = reactionMs / sampleMs;
        return Math.Clamp(1.5 - 0.6 * f, 0.6, 1.5);
    }

    public void ApplyVote(Track t, Vote vote, int reactionMs, double sampleMs, Mood mood)
    {
        var w = ReactionWeight(reactionMs, sampleMs);
        Seen.Add(t.Key);
        if (!string.IsNullOrEmpty(t.ArtistKey))
        {
            ArtistNames[t.ArtistKey] = t.Artist;
            // Prefer a Deezer id: it unlocks related-artist lookups without a name search.
            if (!ArtistIds.TryGetValue(t.ArtistKey, out var known) || (known.StartsWith("am:") && !t.ArtistId.StartsWith("am:")))
                ArtistIds[t.ArtistKey] = t.ArtistId;
        }
        switch (vote)
        {
            case Vote.Hooked: HookedTracks.Add(t.Key); Loved.Add(t.Key); Kept.Add(t.Key); break;
            case Vote.Love: Loved.Add(t.Key); Kept.Add(t.Key); break;
            case Vote.Keep: Kept.Add(t.Key); break;
            case Vote.NotThis:
            case Vote.KillGenre: Rejected.Add(t.Key); break;
            case Vote.Skip: return;
        }
        foreach (var ctx in mood == Mood.Any ? new[] { Global } : new[] { Global, mood.ToString() })
        {
            foreach (var f in Features(t))
            {
                var (s, fl) = Delta(f[0], vote, w);
                var st = Get(ctx, f, create: true)!;
                st.A += s; st.B += fl;
            }
        }
    }

    /// <summary>(successes, failures) added to a feature for a vote.</summary>
    internal static (double s, double f) Delta(char kind, Vote v, double w) => (kind, v) switch
    {
        (_, Vote.Hooked) => Scale(Delta(kind, Vote.Love, w), 1.5),
        ('g', Vote.Love) => (1.5 * w, 0),
        ('a', Vote.Love) => (2.0 * w, 0),
        (_, Vote.Love) => (w, 0),
        ('g', Vote.Keep) or ('a', Vote.Keep) => (w, 0),
        (_, Vote.Keep) => (0.5 * w, 0),
        ('g', Vote.NotThis) => (0.3 * w, 0),          // "not this song, genre is fine"
        ('l', Vote.NotThis) => (0, 0.5 * w),          // the language may be why
        ('l', Vote.KillGenre) => (0, w),
        ('a', Vote.NotThis) => (0, w),
        (_, Vote.NotThis) => (0, 0.3 * w),
        ('g', Vote.KillGenre) => (0, 2.5 * w),
        ('a', Vote.KillGenre) => (0, w),
        _ => (0, 0),
    };

    static (double, double) Scale((double s, double f) d, double k) => (d.s * k, d.f * k);

    /// <summary>Playoff winner gets a nudge over the loser.</summary>
    public void ApplyDuel(Track winner, Track loser, Mood mood)
    {
        foreach (var ctx in mood == Mood.Any ? new[] { Global } : new[] { Global, mood.ToString() })
        {
            Get(ctx, $"a:{winner.ArtistKey}", true)!.A += 0.5;
            if (loser.ArtistKey != winner.ArtistKey) Get(ctx, $"a:{loser.ArtistKey}", true)!.B += 0.25;
        }
    }

    public BetaStat? Get(string ctx, string feature, bool create = false)
    {
        if (!Contexts.TryGetValue(ctx, out var d))
        {
            if (!create) return null;
            Contexts[ctx] = d = new();
        }
        if (!d.TryGetValue(feature, out var st))
        {
            if (!create) return null;
            d[feature] = st = new BetaStat();
        }
        return st;
    }

    /// <summary>Global evidence counts half; the mood's own evidence counts fully.</summary>
    public (double a, double b) Blended(Mood mood, string feature)
    {
        var g = Get(Global, feature);
        double a = 1 + ((g?.A ?? 1) - 1) * (mood == Mood.Any ? 1 : 0.5);
        double b = 1 + ((g?.B ?? 1) - 1) * (mood == Mood.Any ? 1 : 0.5);
        if (mood != Mood.Any && Get(mood.ToString(), feature) is { } c) { a += c.A - 1; b += c.B - 1; }
        return (a, b);
    }

    /// <summary>Old opinions fade toward neutral each run so one bad night doesn't shrink the pool forever.</summary>
    public void Decay(double factor = 0.97)
    {
        foreach (var d in Contexts.Values)
            foreach (var st in d.Values) { st.A = 1 + (st.A - 1) * factor; st.B = 1 + (st.B - 1) * factor; }
    }

    public double GenreMean(int genreId) => Blended(Mood.Any, $"g:{genreId}") is var (a, b) ? a / (a + b) : 0.5;

    /// <summary>
    /// One-time upgrade: artist features used to be keyed by Deezer id; now by normalised name so the
    /// same artist from Apple and Deezer is one belief. Merges evidence; idempotent via ArtistKeysV2.
    /// </summary>
    public void MigrateArtistKeys()
    {
        if (ArtistKeysV2) return;
        var oldNames = new Dictionary<string, string>(ArtistNames);   // old: deezerId -> name
        ArtistNames.Clear();
        foreach (var d in Contexts.Values)
            foreach (var f in d.Keys.Where(k => k.StartsWith("a:")).ToList())
            {
                var id = f[2..];
                if (!oldNames.TryGetValue(id, out var name)) continue;
                var key = ItunesPreviews.Norm(name);
                if (key.Length == 0) continue;
                var st = d[f]; d.Remove(f);
                if (d.TryGetValue($"a:{key}", out var into)) { into.A += st.A - 1; into.B += st.B - 1; }
                else d[$"a:{key}"] = st;
                ArtistNames[key] = name;
                ArtistIds.TryAdd(key, id);
            }
        foreach (var (id, name) in oldNames)
            if (ItunesPreviews.Norm(name) is { Length: > 0 } k) { ArtistNames.TryAdd(k, name); ArtistIds.TryAdd(k, id); }
        ArtistKeysV2 = true;
    }

    /// <summary>Liked artists by key, strongest first.</summary>
    public IEnumerable<(string artistKey, double mean, double evidence)> TopArtists(Mood mood, int n)
    {
        var ids = Contexts.Values.SelectMany(d => d.Keys).Where(k => k.StartsWith("a:")).Distinct();
        return ids.Select(f => { var (a, b) = Blended(mood, f); return (f[2..], a / (a + b), a + b - 2); })
                  .Where(x => x.Item2 > 0.6).OrderByDescending(x => x.Item2 * Math.Log(2 + x.Item3)).Take(n);
    }
}

/// <summary>
/// Per-listener hook finder: the weights the browser uses to score windows, learned from votes, plus an
/// old-vs-new scoreboard. Only positive votes teach it: disliking a song isn't the window's fault.
/// </summary>
public sealed class HookTuning
{
    public static readonly string[] Names = { "repeat", "energy", "lift", "activity", "bright" };
    public static Dictionary<string, double> Defaults() => new() { ["repeat"] = 0.45, ["energy"] = 0.2, ["lift"] = 0.15, ["activity"] = 0.1, ["bright"] = 0.1 };

    public Dictionary<string, double> Weights { get; set; } = Defaults();
    public double Baseline { get; set; } = 0.5;
    public Dictionary<string, PickerStats> Stats { get; set; } = new();

    public const double LearningRate = 0.1, MinWeight = 0.02;

    /// <summary>How well a window landed: hooked = 1; love/keep score by speed; each replay adds a little.</summary>
    public static double? Reward(Vote v, int reactionMs, double sampleMs, int replays)
    {
        double speed = reactionMs <= 0 || sampleMs <= 0 ? 0.5 : Math.Clamp(1 - reactionMs / sampleMs, 0, 1);
        double? r = v switch
        {
            Vote.Hooked => 1.0,
            Vote.Love => 0.4 + 0.6 * speed,
            Vote.Keep => 0.2 + 0.5 * speed,
            _ => null,
        };
        return r is double x ? Math.Min(1, x + 0.1 * replays) : null;
    }

    public void Record(PlayInfo play, Vote v, int reactionMs, double sampleMs)
    {
        if (string.IsNullOrEmpty(play.Picker) || v == Vote.Skip) return;
        var st = Stats.TryGetValue(play.Picker, out var s) ? s : Stats[play.Picker] = new PickerStats();
        st.Samples++;
        st.Replays += play.Replays;
        var reward = Reward(v, reactionMs, sampleMs, play.Replays);
        if (reward is not double r) return;
        st.Positives++;
        st.RewardSum += r;
        if (v == Vote.Hooked) st.Hooked++;

        // Policy-gradient-style nudge, v2 windows only: features above average in a well-received window gain weight.
        if (play.Picker != "v2" || play.Features is not { Count: > 0 } f) return;
        double adv = r - Baseline;
        Baseline = 0.9 * Baseline + 0.1 * r;
        foreach (var k in Names)
            if (f.TryGetValue(k, out var x)) Weights[k] = Math.Max(MinWeight, Weights.GetValueOrDefault(k, MinWeight) + LearningRate * adv * (x - 0.5));
        double sum = Weights.Values.Sum();
        foreach (var k in Weights.Keys.ToList()) Weights[k] /= sum;
    }
}

public sealed class PickerStats
{
    public int Samples { get; set; }
    public int Positives { get; set; }
    public int Hooked { get; set; }
    public int Replays { get; set; }
    public double RewardSum { get; set; }
    /// <summary>Average reward per sample played (0 for disliked songs): the A/B number.</summary>
    public double Score => Samples == 0 ? 0 : RewardSum / Samples;
}

public static class Similarity
{
    /// <summary>
    /// Taste similarity of two listeners in [0,1]: cosine of their genre/artist/language leanings over the
    /// features both have evidence for, shrunk toward 0 when they share little.
    /// </summary>
    public static double Between(PreferenceModel a, PreferenceModel b)
    {
        var fa = Leanings(a); var fb = Leanings(b);
        var shared = fa.Keys.Where(fb.ContainsKey).ToList();
        if (shared.Count == 0) return 0;
        double dot = 0, na = 0, nb = 0;
        foreach (var k in shared) { dot += fa[k] * fb[k]; na += fa[k] * fa[k]; nb += fb[k] * fb[k]; }
        if (na == 0 || nb == 0) return 0;
        double cos = dot / Math.Sqrt(na * nb);
        return Math.Max(0, cos) * shared.Count / (shared.Count + 5.0);
    }

    static Dictionary<string, double> Leanings(PreferenceModel m) =>
        m.Contexts.TryGetValue(PreferenceModel.Global, out var d)
            ? d.Where(kv => kv.Key[0] is 'g' or 'a' or 'l' && kv.Value.Evidence >= 1).ToDictionary(kv => kv.Key, kv => kv.Value.Mean - 0.5)
            : new();
}
