namespace HookMe;

/// <summary>
/// Chooses the next samples. The goal of the sampling minutes is the best possible final playlist, while
/// staying fun to listen to. Three modes:
///   Probe  – early in a session (shorter when there's history): cover different-sounding regions, prefer
///            what we're most unsure about, avoid known-bad areas.
///   Focus  – sample around the "playlist bar": songs whose verdict would change the playlist the most
///            (straddle: β·σ − |μ − bar|), with a pull toward likely likes.
///   Guard  – fun guard: after a run of duds, play a confident likely banger; on a hot streak, explore.
/// Batches are diversified by fantasizing each pick before choosing the next.
/// Two listeners (converge) use a soft-min of both predictions, so a song has to work for both.
/// </summary>
public static class Acquisition
{
    public enum Phase { Probe, Focus, Guard, Explore }

    /// <param name="RecentGenres">Genres of the last few samples served (newest last), for variety.</param>
    /// <param name="Range">The One lane ↔ All over the map slider: how strictly to space out genres.</param>
    public sealed record Context(double Progress, double Adventure, int PlaylistLength, IReadOnlyList<bool> RecentPositives, int HistoryCount,
        IReadOnlyList<IReadOnlySet<int>>? RecentGenres = null, double Range = 0.5, Random? Rng = null);

    public const int GenreWindow = 8;

    /// <summary>Most samples one genre may take out of the last 8: 4 for "one lane", 2 for "all over the map".</summary>
    public static int GenreCap(double range) => (int)Math.Round(4 - 2 * Math.Clamp(range, 0, 1));

    /// <summary>
    /// Chance that a pick is exploratory rather than targeted. High early in a run (so one vote can't turn it into a
    /// radio station), shrinking as the run goes on and as history accumulates; scaled by the Adventure slider.
    /// </summary>
    public static double ExploreChance(Context c) =>
        Math.Clamp((0.55 - 0.6 * c.Progress) / (1 + c.HistoryCount / 40.0), 0.08, 0.55) * (0.6 + 0.8 * Math.Clamp(c.Adventure, 0, 1));

    public static double ProbeFraction(double adventure, int historyCount) =>
        (0.15 + 0.2 * Math.Clamp(adventure, 0, 1)) / (1 + historyCount / 60.0);

    public static Phase PhaseFor(Context c)
    {
        var r = c.RecentPositives;
        if (r.Count >= 4 && r.TakeLast(4).Count(x => x) <= 1) return Phase.Guard;
        if (c.Progress < ProbeFraction(c.Adventure, c.HistoryCount)) return Phase.Probe;
        if (r.Count >= 5 && r.TakeLast(5).All(x => x)) return Phase.Explore;
        return Phase.Focus;
    }

    /// <summary>Joint value of a song for one or two listeners, and its uncertainty.</summary>
    public static (double mu, double sd) Joint(IReadOnlyList<(double mu, double sd)> p)
    {
        if (p.Count == 1) return p[0];
        const double t = 0.15;   // soft-min temperature: ≈ the less happy listener, with a little credit for the other
        double wa = Math.Exp(-p[0].mu / t), wb = Math.Exp(-p[1].mu / t), z = wa + wb;
        double mu = -t * Math.Log(z / 2);   // soft-min, exact when both agree
        double ga = wa / z, gb = wb / z;
        double sd = Math.Sqrt(ga * ga * p[0].sd * p[0].sd + gb * gb * p[1].sd * p[1].sd);
        return (mu, sd);
    }

    public static double Score(Phase phase, (double mu, double sd) j, double bar, double adventure) => phase switch
    {
        Phase.Probe => j.mu < -0.45 ? double.MinValue : j.sd + 0.3 * j.mu,
        Phase.Guard => j.mu - 0.3 * j.sd,
        Phase.Explore => j.mu < -0.45 ? double.MinValue : j.sd + 0.15 * j.mu,
        _ => (1.2 + 0.8 * adventure) * j.sd - Math.Abs(j.mu - bar) + 0.4 * j.mu,
    };

    /// <summary>The playlist bar: the predicted value of the K-th best candidate (or a sensible floor).</summary>
    public static double Bar(IEnumerable<double> jointMeans, int k)
    {
        var top = jointMeans.OrderByDescending(x => x).Take(Math.Max(1, k)).ToList();
        return Math.Max(0.25, top.Count == 0 ? 0.25 : top[^1]);
    }

    /// <summary>Picks n candidates. models: one GP per listener (1 or 2).</summary>
    public static (List<Track> picks, Phase phase) Pick(IReadOnlyList<Track> pool, int n, IReadOnlyList<TasteGP> models,
        Func<Track, Item> item, Context c, List<PickTrace>? trace = null)
    {
        var phase = PhaseFor(c);
        var picks = new List<Track>();
        if (pool.Count == 0 || n <= 0) return (picks, phase);
        var items = pool.Select(t => (t, x: item(t))).ToList();
        var gps = models.ToList();
        double bar = Bar(items.Select(i => Joint(gps.Select(g => g.Predict(i.x)).ToList()).mu), c.PlaylistLength);
        var artists = new HashSet<string>();
        var window = (c.RecentGenres ?? Array.Empty<IReadOnlySet<int>>()).TakeLast(GenreWindow - 1).ToList();
        int cap = GenreCap(c.Range);
        for (int round = 0; round < n && items.Count > 0; round++)
        {
            // Mix: some picks explore regardless of phase (never during the fun guard, which is there to land a hit).
            var mode = phase is Phase.Focus or Phase.Explore && c.Rng != null && c.Rng.NextDouble() < ExploreChance(c) ? Phase.Probe : phase;
            var counts = window.SelectMany(g => g).GroupBy(g => g).ToDictionary(g => g.Key, g => g.Count());
            int best = -1; double bestScore = double.MinValue; bool bestCapped = true;
            for (int i = 0; i < items.Count; i++)
            {
                var j = Joint(gps.Select(g => g.Predict(items[i].x)).ToList());
                var genres = items[i].t.Genres;
                int repeats = genres.Sum(g => counts.GetValueOrDefault(g));
                bool capped = genres.Any(g => counts.GetValueOrDefault(g) >= cap);
                double s = Score(mode, j, bar, c.Adventure)
                           - (artists.Contains(items[i].t.ArtistKey) ? 0.3 : 0)
                           - (0.05 + 0.1 * c.Range) * repeats;
                // Genre cap: a capped song only wins if every candidate is capped.
                if (best < 0 || (bestCapped && !capped) || (capped == bestCapped && s > bestScore)) { bestScore = s; best = i; bestCapped = capped; }
            }
            if (best < 0) break;
            var chosen = items[best];
            if (trace != null)
            {
                var preds = gps.Select(g => g.Predict(chosen.x)).ToList();
                var jc = Joint(preds);
                var counts2 = window.SelectMany(g => g).GroupBy(g => g).ToDictionary(g => g.Key, g => g.Count());
                trace.Add(new PickTrace(chosen.t.Key, mode == phase ? phase.ToString() : $"{phase}>Probe", Math.Round(jc.mu, 3), Math.Round(jc.sd, 3),
                    preds.Select(p => Math.Round(TasteGP.PLike(p), 3)).ToList(), Math.Round(bestScore, 3), bestCapped,
                    chosen.t.Genres.Sum(g => counts2.GetValueOrDefault(g))));
            }
            picks.Add(chosen.t);
            artists.Add(chosen.t.ArtistKey);
            window.Add(chosen.t.Genres);
            if (window.Count > GenreWindow - 1) window.RemoveAt(0);
            items.RemoveAt(best);
            if (round + 1 < n) gps = gps.Select(g => g.Fantasize(chosen.x)).ToList();
        }
        return (picks, phase);
    }

    /// <summary>
    /// How much two listeners' musical worlds overlap, from their models over a reference set of songs:
    /// cosine of their like-probabilities, plus how many songs both would very likely enjoy ("shared bangers").
    /// </summary>
    public static (double overlap, int shared) Overlap(TasteGP a, TasteGP b, IEnumerable<Item> reference)
    {
        double ab = 0, aa = 0, bb = 0; int shared = 0;
        foreach (var x in reference)
        {
            double pa = TasteGP.PLike(a.Predict(x)), pb = TasteGP.PLike(b.Predict(x));
            ab += pa * pb; aa += pa * pa; bb += pb * pb;
            if (pa * pb >= 0.5) shared++;
        }
        return (aa == 0 || bb == 0 ? 0 : ab / Math.Sqrt(aa * bb), shared);
    }
}
