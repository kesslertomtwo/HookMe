namespace HookMe;

/// <summary>How two listeners' votes in one session line up, and the headline match number.</summary>
public sealed record ConvergeView(int Samples, int Agree, int Disagree, int BothLiked, double Agreement, double Similarity, int Compatibility, int? Previous,
                                  double? Overlap = null, int? SharedFound = null);

/// <summary>One point in a pair's history: lets the app say "48% → 71% over 3 sessions".</summary>
public sealed record PairPoint(string RunId, DateTimeOffset At, int Compatibility, int BothLiked, int Samples);

public static class Convergence
{
    public static string PairKey(string a, string b) => string.CompareOrdinal(a, b) < 0 ? $"{a}|{b}" : $"{b}|{a}";

    static bool? Positive(Vote v) => v switch
    {
        Vote.Love or Vote.Keep or Vote.Hooked => true,
        Vote.NotThis or Vote.KillGenre => false,
        _ => null,   // Skip: no opinion
    };

    /// <summary>
    /// Agreement = samples where both had the same reaction (both liked or both passed) ÷ samples both reacted to.
    /// Compatibility blends this session's agreement (60%) with long-run taste similarity (40%), so one odd
    /// session doesn't swing it wildly. Before any shared reactions, agreement counts as 50%.
    /// </summary>
    /// <summary>
    /// With taste models: Overlap (cosine of the two listeners' like-probabilities over songs on hand) replaces the
    /// coarse genre/artist similarity, and SharedFound counts songs both would very likely enjoy.
    /// </summary>
    public static ConvergeView WithOverlap(ConvergeView v, double overlap, int shared) => v with
    {
        Overlap = Math.Round(overlap, 3), SharedFound = shared,
        Compatibility = (int)Math.Round(100 * (0.5 * v.Agreement + 0.5 * Math.Clamp(overlap, 0, 1))),
    };

    public static ConvergeView Compute(RunRecord run, string a, string b, double similarity, int? previous)
    {
        int agree = 0, disagree = 0, both = 0, samples = 0;
        foreach (var g in run.Votes.GroupBy(v => v.TrackKey))
        {
            var va = g.LastOrDefault(v => v.ProfileId == a); var vb = g.LastOrDefault(v => v.ProfileId == b);
            if (va == null || vb == null) continue;
            samples++;
            if (Positive(va.Vote) is not bool pa || Positive(vb.Vote) is not bool pb) continue;
            if (pa == pb) agree++; else disagree++;
            if (pa && pb) both++;
        }
        double agreement = agree + disagree == 0 ? 0.5 : (double)agree / (agree + disagree);
        int compat = (int)Math.Round(100 * (0.6 * agreement + 0.4 * Math.Clamp(similarity, 0, 1)));
        return new ConvergeView(samples, agree, disagree, both, Math.Round(agreement, 3), Math.Round(similarity, 3), compat, previous);
    }
}
