namespace HookMe;

/// <summary>
/// A track as the taste model sees it: a standardized sound fingerprint (if the browser has analysed the clip)
/// plus metadata. Missing audio is fine: the kernel then relies on metadata alone, with more uncertainty.
/// </summary>
public sealed record Item(string Key, double[]? Audio, IReadOnlySet<int> Genres, string ArtistKey, double Pop, int? Year, string Lang,
                          IReadOnlyDictionary<string, double>? Ctx = null)
{
    public static Item From(Track t, double[]? standardizedAudio, IReadOnlyDictionary<string, double>? ctx = null) =>
        new(t.Key, standardizedAudio, t.Genres, t.ArtistKey, t.Popularity, t.Year, t.Language, ctx);
}

/// <summary>Running mean/std per audio dimension (Welford), so fingerprints from different songs are comparable.</summary>
public sealed class FeatureStats
{
    public int Version { get; set; }
    public long N { get; set; }
    public double[] Mean { get; set; } = Array.Empty<double>();
    public double[] M2 { get; set; } = Array.Empty<double>();

    public void Add(float[] x)
    {
        if (Mean.Length != x.Length) { Mean = new double[x.Length]; M2 = new double[x.Length]; N = 0; }
        N++;
        for (int i = 0; i < x.Length; i++)
        {
            double d = x[i] - Mean[i];
            Mean[i] += d / N;
            M2[i] += d * (x[i] - Mean[i]);
        }
    }

    public double[]? Standardize(float[]? x)
    {
        if (x == null || x.Length != Mean.Length || N < 2) return null;
        var z = new double[x.Length];
        for (int i = 0; i < x.Length; i++)
        {
            double sd = Math.Sqrt(M2[i] / (N - 1));
            z[i] = sd < 1e-9 ? 0 : Math.Clamp((x[i] - Mean[i]) / sd, -4, 4);
        }
        return z;
    }
}

/// <summary>
/// Gaussian-process regression of "how much will this listener like this song" (−1..1) with uncertainty.
/// Kernel = sound similarity (RBF on the fingerprint) + metadata similarity (genres, artist, popularity, era,
/// language), scaled down across different moods. Exact inference via Cholesky: n ≤ ~400 observations.
/// </summary>
public sealed class TasteGP
{
    public sealed record Obs(Item X, double Y, double Noise, Mood Mood);

    public sealed class Params
    {
        public Params Clone() => (Params)MemberwiseClone();
        public double AudioVar = 0.55, MetaVar = 0.45;
        public double LengthScaleFactor = 0.25;          // ℓ² = factor · dimensions (simulator-tuned; 0.5 → 0.25 gave +12 pts held-out)
        public double WGenre = 0.25, WArtist = 0.35, WPop = 0.1, WEra = 0.1, WLang = 0.1;   // genre labels are coarse: one vote mustn't sway a whole genre
        public double WContext = 0.3;                    // crowd: shared playlists / similar artists / tags
        public double MoodOther = 0.7, MoodAny = 0.85;
    }

    public static Params DefaultParams = new();
    readonly Params _p;
    readonly List<Obs> _obs;
    readonly Func<Item, double> _prior;
    readonly Mood _mood;
    double[,] _L = new double[0, 0];
    double[] _alpha = Array.Empty<double>();
    public Params Kernel => _p;
    /// <summary>log p(votes | kernel): how well this kernel explains the listener's votes (higher = better).</summary>
    public double LogMarginal { get; private set; }

    public int Count => _obs.Count;
    public IReadOnlyList<Obs> Observations => _obs;

    public TasteGP(IEnumerable<Obs> obs, Func<Item, double> prior, Mood mood, Params? p = null)
    {
        _p = p ?? DefaultParams;
        _obs = obs.ToList();
        _prior = prior;
        _mood = mood;
        Fit();
    }

    double MoodFactor(Mood a, Mood b) => a == b ? 1 : (a == Mood.Any || b == Mood.Any) ? _p.MoodAny : _p.MoodOther;

    /// <summary>Similarity of two songs in [0, AudioVar + MetaVar].</summary>
    public double ItemKernel(Item a, Item b)
    {
        double k = 0;
        if (a.Audio != null && b.Audio != null && a.Audio.Length == b.Audio.Length)
        {
            double d2 = 0;
            for (int i = 0; i < a.Audio.Length; i++) { double d = a.Audio[i] - b.Audio[i]; d2 += d * d; }
            k += _p.AudioVar * Math.Exp(-d2 / (2 * _p.LengthScaleFactor * a.Audio.Length));
        }
        double meta = 0;
        if (a.Genres.Count > 0 && b.Genres.Count > 0)
        {
            int inter = a.Genres.Count(b.Genres.Contains);
            meta += _p.WGenre * inter / (double)(a.Genres.Count + b.Genres.Count - inter);
        }
        if (a.ArtistKey.Length > 0 && a.ArtistKey == b.ArtistKey) meta += _p.WArtist;
        meta += _p.WPop * Math.Exp(-(a.Pop - b.Pop) * (a.Pop - b.Pop) / 0.08);
        if (a.Year is int ya && b.Year is int yb) meta += _p.WEra * Math.Exp(-(ya - yb) * (double)(ya - yb) / 200);
        if (a.Lang != Lang.Unknown && a.Lang == b.Lang) meta += _p.WLang;
        if (a.Ctx != null && b.Ctx != null) meta += _p.WContext * ContextSignals.Cosine(a.Ctx, b.Ctx);
        return k + _p.MetaVar * meta;
    }

    double K(Item a, Mood ma, Item b, Mood mb) => ItemKernel(a, b) * MoodFactor(ma, mb);
    double SelfVar(Item a) => (a.Audio != null ? _p.AudioVar : 0) + _p.MetaVar * (
        (a.Genres.Count > 0 ? _p.WGenre : 0) + (a.ArtistKey.Length > 0 ? _p.WArtist : 0) + _p.WPop
        + (a.Year != null ? _p.WEra : 0) + (a.Lang != Lang.Unknown ? _p.WLang : 0) + (a.Ctx != null ? _p.WContext : 0));

    void Fit()
    {
        int n = _obs.Count;
        var A = new double[n, n];
        for (int i = 0; i < n; i++)
        {
            for (int j = 0; j <= i; j++) A[i, j] = A[j, i] = K(_obs[i].X, _obs[i].Mood, _obs[j].X, _obs[j].Mood);
            A[i, i] += _obs[i].Noise + 1e-6;
        }
        _L = Cholesky(A);
        var r = new double[n];
        for (int i = 0; i < n; i++) r[i] = _obs[i].Y - _prior(_obs[i].X);
        var z = SolveLower(_L, r);
        _alpha = SolveUpperT(_L, z);
        double lml = -0.5 * z.Sum(v => v * v) - n * 0.5 * Math.Log(2 * Math.PI);
        for (int i = 0; i < n; i++) lml -= Math.Log(_L[i, i]);
        LogMarginal = lml;
    }

    /// <summary>
    /// Kernel candidates: how much to trust sound vs. crowd (playlists/similar artists) vs. labels. With enough
    /// votes, each listener gets the mix that best explains their own votes (maximum marginal likelihood).
    /// </summary>
    static readonly (double audio, double meta, double ctx)[] Mixes =
        { (0.55, 0.45, 0.3), (0.8, 0.3, 0.1), (0.3, 0.6, 0.8), (0.55, 0.45, 0.0), (0.2, 0.7, 0.4) };

    public const int MinVotesToAdapt = 12;

    public static TasteGP Fitted(IEnumerable<Obs> obs, Func<Item, double> prior, Mood mood)
    {
        var list = obs.ToList();
        var first = new TasteGP(list, prior, mood, DefaultParams.Clone());   // defaults (calibration may have set the sound weight)
        if (list.Count < MinVotesToAdapt) return first;
        return Mixes.Skip(1).Select(m => new TasteGP(list, prior, mood, With(m))).Append(first).MaxBy(g => g.LogMarginal)!;
    }

    static Params With((double audio, double meta, double ctx) m)
    {
        var p = DefaultParams.Clone();
        p.AudioVar = m.audio; p.MetaVar = m.meta; p.WContext = m.ctx;
        return p;
    }

    /// <summary>Posterior mean and standard deviation for a song in the current mood.</summary>
    public (double mu, double sd) Predict(Item x)
    {
        int n = _obs.Count;
        double mu = _prior(x);
        if (n == 0) return (mu, Math.Sqrt(SelfVar(x)));
        var k = new double[n];
        for (int i = 0; i < n; i++) k[i] = K(_obs[i].X, _obs[i].Mood, x, _mood);
        for (int i = 0; i < n; i++) mu += k[i] * _alpha[i];
        var v = SolveLower(_L, k);
        double var = SelfVar(x);
        for (int i = 0; i < n; i++) var -= v[i] * v[i];
        return (mu, Math.Sqrt(Math.Max(var, 1e-6)));
    }

    /// <summary>
    /// "Pretend we'll hear this one": adds it as an observation at its own predicted value. The mean doesn't move,
    /// but uncertainty around it shrinks, so the next pick in the same batch goes somewhere else.
    /// </summary>
    public TasteGP Fantasize(Item x, double noise = 0.15)
    {
        var (mu, _) = Predict(x);
        return new TasteGP(_obs.Append(new Obs(x, mu, noise, _mood)), _prior, _mood, _p);
    }

    /// <summary>Probability this listener would at least "keep" the song (latent value above 0.25).</summary>
    public static double PLike((double mu, double sd) p) => NormalCdf((p.mu - 0.25) / Math.Sqrt(p.sd * p.sd + 0.04));

    // ---- reward model ----

    /// <summary>Vote → value in −1..1. Skip (no answer in time) is weak evidence of "meh".</summary>
    public static double Reward(Vote v) => v switch
    {
        Vote.Hooked => 1.0, Vote.Love => 0.75, Vote.Keep => 0.4, Vote.NotThis => -0.5, Vote.KillGenre => -0.9, _ => -0.15,
    };

    /// <summary>Observation noise: quick gut calls are trusted more; old sessions fade; skips are vague.</summary>
    public static double Noise(Vote v, int reactionMs, double sampleMs, int runsAgo)
    {
        double baseNoise = v == Vote.Skip ? 0.6 : 0.12 * (0.6 + 0.8 * Math.Min(1.5, reactionMs <= 0 || sampleMs <= 0 ? 0.6 : reactionMs / sampleMs));
        return baseNoise * (1 + 0.15 * Math.Max(0, runsAgo));
    }

    // ---- linear algebra ----
    static double[,] Cholesky(double[,] A)
    {
        int n = A.GetLength(0);
        var L = new double[n, n];
        for (int i = 0; i < n; i++)
            for (int j = 0; j <= i; j++)
            {
                double s = A[i, j];
                for (int k = 0; k < j; k++) s -= L[i, k] * L[j, k];
                if (i == j) L[i, i] = Math.Sqrt(Math.Max(s, 1e-9));
                else L[i, j] = s / L[j, j];
            }
        return L;
    }

    static double[] SolveLower(double[,] L, double[] b)
    {
        int n = b.Length; var x = new double[n];
        for (int i = 0; i < n; i++) { double s = b[i]; for (int k = 0; k < i; k++) s -= L[i, k] * x[k]; x[i] = s / L[i, i]; }
        return x;
    }

    static double[] SolveUpperT(double[,] L, double[] b)
    {
        int n = b.Length; var x = new double[n];
        for (int i = n - 1; i >= 0; i--) { double s = b[i]; for (int k = i + 1; k < n; k++) s -= L[k, i] * x[k]; x[i] = s / L[i, i]; }
        return x;
    }

    public static double NormalCdf(double z)
    {
        // Abramowitz–Stegun 7.1.26
        double t = 1 / (1 + 0.3275911 * Math.Abs(z) / Math.Sqrt(2));
        double erf = 1 - t * (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429)))) * Math.Exp(-z * z / 2);
        return 0.5 * (1 + Math.Sign(z) * erf);
    }
}

/// <summary>Builds each listener's taste model from their whole history plus the session in progress.</summary>
public sealed class TasteService
{
    public const int MaxObservations = 320;
    readonly AppStore _store;
    public TasteService(AppStore store) => _store = store;

    public Item ItemOf(Track t) => _store.Locked(() => Item.From(t,
        t.AudioVersion == AudioDescriptor.Version ? Weighted(_store.AudioStats.Standardize(t.Audio), _store.AudioWeights) : null,
        ContextSignals.Normalized(_store.ArtistContext.GetValueOrDefault(t.ArtistKey))));

    /// <summary>Settings-based prior: most random music isn't your thing; loved genres and your popularity taste lift it.</summary>
    public static Func<Item, double> Prior(Settings s) => x =>
        -0.15 + (x.Genres.Any(s.LovedGenres.Contains) ? 0.3 : 0) + 0.4 * (0.5 - Math.Abs(x.Pop - s.Popularity));

    static double[]? Weighted(double[]? z, double[]? w)
    {
        if (z == null || w == null || w.Length != z.Length) return z;
        for (int i = 0; i < z.Length; i++) z[i] *= w[i];
        return z;
    }

    public List<TasteGP.Obs> Observations(string profileId, IEnumerable<(VoteRecord v, Mood mood)>? current = null)
    {
        var sampleMs = _store.Profile(profileId).Settings.SampleSeconds * 1000;
        return _store.Locked(() =>
        {
            var list = new List<(VoteRecord v, Mood mood, int ago)>();
            var runs = _store.Runs.Where(r => r.ProfileIds.Contains(profileId)).ToList();
            for (int i = 0; i < runs.Count; i++)
                foreach (var v in runs[i].Votes.Where(v => v.ProfileId == profileId)) list.Add((v, runs[i].Mood, runs.Count - i));
            foreach (var (v, m) in current ?? Enumerable.Empty<(VoteRecord, Mood)>())
                if (v.ProfileId == profileId) list.Add((v, m, 0));
            // Latest vote per track wins; keep the most recent observations.
            return list.GroupBy(x => x.v.TrackKey).Select(g => g.Last())
                .Where(x => _store.Tracks.ContainsKey(x.v.TrackKey))
                .OrderBy(x => x.ago).Take(MaxObservations)
                .Select(x => new TasteGP.Obs(ItemOf(_store.Tracks[x.v.TrackKey]), TasteGP.Reward(x.v.Vote),
                    TasteGP.Noise(x.v.Vote, x.v.ReactionMs, sampleMs, x.ago), x.mood))
                .ToList();
        });
    }

    public TasteGP Build(string profileId, Mood mood, IEnumerable<(VoteRecord, Mood)>? current = null) =>
        TasteGP.Fitted(Observations(profileId, current), Prior(_store.Profile(profileId).Settings), mood);
}
