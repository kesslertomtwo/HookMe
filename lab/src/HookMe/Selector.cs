namespace HookMe;

/// <summary>Thompson-sampling scorer and diversity-aware picker. Pure: all randomness comes from the injected Random.</summary>
public sealed class Selector
{
    readonly Random _rng;
    public Selector(Random rng) => _rng = rng;

    /// <summary>Score in [0,1]. sampled=true draws from the beliefs (exploration); false uses means (final playlist).</summary>
    public double Score(Track t, IReadOnlyList<PreferenceModel> models, Mood mood, Settings s, bool sampled)
    {
        if (t.Genres.Any(g => s.HatedGenres.Contains(g)) || !Lang.Allowed(t, s)) return 0;
        // Duo: "least misery" — a track must work for everyone, with a little credit for the average.
        var per = models.Select(m => ScoreOne(t, m, mood, s, sampled)).ToList();
        return per.Count == 1 ? per[0] : 0.75 * per.Min() + 0.25 * per.Average();
    }

    double ScoreOne(Track t, PreferenceModel m, Mood mood, Settings s, bool sampled)
    {
        if (m.Rejected.Contains(t.Key)) return 0;
        // Adventurous = fewer effective observations = wider beliefs = more exploration.
        double k = Lerp(1.0, 0.3, s.Adventure);
        double unknownMean = Lerp(0.38, 0.62, s.Adventure);
        double sum = 0, wsum = 0;
        var genres = t.Genres.Count == 0 ? new List<string>() : t.Genres.Select(g => $"g:{g}").ToList();
        double gv = genres.Count == 0 ? unknownMean : genres.Average(f => Value(m, mood, f, k, unknownMean, sampled, s));
        sum += 0.35 * gv; wsum += 0.35;
        foreach (var f in PreferenceModel.Features(t).Where(f => f[0] != 'g'))
        {
            double w = f[0] switch { 'a' => 0.35, 'l' => 0.15, _ => 0.1 };
            sum += w * Value(m, mood, f, k, unknownMean, sampled, s); wsum += w;
        }
        double popFit = 1 - Math.Abs(t.Popularity - s.Popularity);
        return 0.75 * (sum / wsum) + 0.25 * popFit;
    }

    double Value(PreferenceModel m, Mood mood, string f, double k, double unknownMean, bool sampled, Settings s)
    {
        var (a, b) = m.Blended(mood, f);
        if (f.StartsWith("g:") && int.TryParse(f.AsSpan(2), out var gid) && s.LovedGenres.Contains(gid)) a += 3;
        if (a + b - 2 < 0.01)
            return sampled ? 0.5 * unknownMean + 0.5 * _rng.NextDouble() : unknownMean;
        a = 1 + (a - 1) * k; b = 1 + (b - 1) * k;
        return sampled ? SampleBeta(a, b) : a / (a + b);
    }

    /// <summary>Greedy pick of n tracks: best sampled score minus repetition penalties (artist always, genre scaled by Range).</summary>
    public List<Track> Pick(IEnumerable<Track> pool, int n, IReadOnlyList<PreferenceModel> models, Mood mood, Settings s,
                            IEnumerable<Track>? recent = null, bool sampled = true, IReadOnlyDictionary<string, double>? boost = null)
    {
        // boost: social proof, e.g. "hooked a listener with similar taste". Added after filtering, so it never revives a vetoed track.
        var scored = pool.Select(t => (t, sc: Score(t, models, mood, s, sampled)))
            .Where(x => x.sc > 0).Select(x => (x.t, sc: x.sc + (boost?.GetValueOrDefault(x.t.Key) ?? 0))).ToList();
        var genreCount = new Dictionary<int, int>();
        var artistCount = new Dictionary<string, int>();
        foreach (var r in recent ?? Enumerable.Empty<Track>()) Count(r, genreCount, artistCount);
        var picked = new List<Track>();
        while (picked.Count < n && scored.Count > 0)
        {
            int best = -1; double bestV = double.MinValue;
            for (int i = 0; i < scored.Count; i++)
            {
                var (t, sc) = scored[i];
                double pen = 0.3 * artistCount.GetValueOrDefault(t.ArtistKey)
                           + s.Range * 0.12 * t.Genres.Sum(g => genreCount.GetValueOrDefault(g));
                if (sc - pen > bestV) { bestV = sc - pen; best = i; }
            }
            var chosen = scored[best].t;
            scored.RemoveAt(best);
            picked.Add(chosen);
            Count(chosen, genreCount, artistCount);
        }
        return picked;
    }

    static void Count(Track t, Dictionary<int, int> g, Dictionary<string, int> a)
    {
        foreach (var x in t.Genres) g[x] = g.GetValueOrDefault(x) + 1;
        a[t.ArtistKey] = a.GetValueOrDefault(t.ArtistKey) + 1;
    }

    static double Lerp(double a, double b, double t) => a + (b - a) * Math.Clamp(t, 0, 1);

    public double SampleBeta(double a, double b)
    {
        var x = SampleGamma(a); var y = SampleGamma(b);
        return x / (x + y);
    }

    // Marsaglia–Tsang; boost for shape < 1.
    double SampleGamma(double shape)
    {
        if (shape < 1) return SampleGamma(shape + 1) * Math.Pow(_rng.NextDouble(), 1 / shape);
        double d = shape - 1.0 / 3, c = 1 / Math.Sqrt(9 * d);
        while (true)
        {
            double x, v;
            do { x = Normal(); v = 1 + c * x; } while (v <= 0);
            v = v * v * v;
            double u = _rng.NextDouble();
            if (u < 1 - 0.0331 * x * x * x * x) return d * v;
            if (Math.Log(u) < 0.5 * x * x + d * (1 - v + Math.Log(v))) return d * v;
        }
    }

    double Normal()
    {
        double u1 = 1 - _rng.NextDouble(), u2 = _rng.NextDouble();
        return Math.Sqrt(-2 * Math.Log(u1)) * Math.Cos(2 * Math.PI * u2);
    }

    /// <summary>How many samples fit the time budget, given how fast this person usually decides.</summary>
    public static int SessionSize(Settings s, double avgDecisionMs)
    {
        double per = Math.Max(s.SampleSeconds, avgDecisionMs / 1000.0) + 0.6; // clip (or decision, if slower) + transition
        return Math.Clamp((int)(s.BudgetMinutes * 60 / per), 8, 120);
    }
}
