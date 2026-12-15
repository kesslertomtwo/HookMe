namespace HookMe.Tests;

/// <summary>
/// Synthetic music world for comparing algorithms. Songs live in a hidden 8-D "style space" (12 styles,
/// artists clustered within styles); the app only sees what the real app sees: coarse genre labels (2 styles
/// share a genre, 15% mislabelled), artist, popularity, year, and a noisy 28-number sound fingerprint that is a
/// random linear view of the hidden space. Listeners like 2 styles, have artist quirks and voting noise.
/// "Bangers" = a listener's top 8% of the catalog. This encodes one key assumption: that what you hear in a
/// clip (timbre, tempo, energy…) partly predicts taste; the noise level sets how partly.
/// </summary>
public sealed class SimWorld
{
    public const int Latent = 8, Styles = 12;
    public readonly List<Track> Tracks = new();
    public readonly Dictionary<string, double[]> Hidden = new();
    public readonly Dictionary<string, int> StyleOf = new();
    public readonly double[][] Centers;
    public readonly FeatureStats Stats = new() { Version = AudioDescriptor.Version };
    public readonly Random Rng;

    /// <summary>Crowd playlists: each mixes 1–2 styles (people file similar music together), 10% stray picks.</summary>
    public readonly Dictionary<string, IReadOnlyDictionary<string, double>> ArtistCtx = new();
    public bool UseContext = true;

    public SimWorld(int seed, int tracks = 1800, double audioNoise = 0.6, int playlists = 400)
    {
        Rng = new Random(seed);
        Centers = Enumerable.Range(0, Styles).Select(_ => Gauss(Latent, 2.0)).ToArray();
        var W = Enumerable.Range(0, AudioDescriptor.Length).Select(_ => Gauss(Latent, 1.0)).ToArray();
        int genres = 6, perArtist = 6;
        for (int a = 0; a * perArtist < tracks; a++)
        {
            int style = Rng.Next(Styles);
            var artistCenter = Add(Centers[style], Gauss(Latent, 0.6));
            int rank = (int)Math.Pow(10, 2 + 4 * Rng.NextDouble()), year = 1970 + Rng.Next(56);
            for (int i = 0; i < perArtist; i++)
            {
                var h = Add(artistCenter, Gauss(Latent, 0.45));
                var g = new HashSet<int> { style % genres };
                if (Rng.NextDouble() < 0.15) g = new HashSet<int> { Rng.Next(genres) };
                var audio = W.Select(w => (float)(Dot(w, h) + audioNoise * N())).ToArray();
                var t = new Track
                {
                    Key = $"sim:{a}-{i}", Title = $"Song {a}-{i}", Artist = $"Artist {a}", ArtistId = $"{a}", Rank = rank, Year = year,
                    Genres = g, Audio = audio, AudioVersion = AudioDescriptor.Version,
                };
                Tracks.Add(t); Hidden[t.Key] = h; StyleOf[t.Key] = style; Stats.Add(audio);
            }
        }
        var raw = new Dictionary<string, Dictionary<string, double>>();
        var byStyle = Tracks.GroupBy(t => StyleOf[t.Key]).ToDictionary(g => g.Key, g => g.Select(t => t.ArtistId).Distinct().ToList());
        for (int p = 0; p < playlists; p++)
        {
            var styles = Rng.NextDouble() < 0.7 ? new[] { Rng.Next(Styles) } : new[] { Rng.Next(Styles), Rng.Next(Styles) };
            for (int i = 0; i < 12; i++)
            {
                var artists = Rng.NextDouble() < 0.1 ? Tracks.Select(t => t.ArtistId).Distinct().ToList() : byStyle[styles[Rng.Next(styles.Length)]];
                var a = artists[Rng.Next(artists.Count)];
                (raw.TryGetValue(a, out var d) ? d : raw[a] = new())[$"pl:{p}"] = 1;
            }
        }
        foreach (var (a, d) in raw)
        {
            double n = Math.Sqrt(d.Values.Sum(v => v * v));
            ArtistCtx[$"artist{a}"] = d.ToDictionary(kv => kv.Key, kv => kv.Value / n);
        }
    }

    public double N() { double u1 = 1 - Rng.NextDouble(), u2 = Rng.NextDouble(); return Math.Sqrt(-2 * Math.Log(u1)) * Math.Cos(2 * Math.PI * u2); }
    public double[] Gauss(int d, double s) => Enumerable.Range(0, d).Select(_ => s * N()).ToArray();
    static double[] Add(double[] a, double[] b) => a.Select((x, i) => x + b[i]).ToArray();
    static double Dot(double[] a, double[] b) { double s = 0; for (int i = 0; i < a.Length; i++) s += a[i] * b[i]; return s; }
    public Item ItemOf(Track t) => Item.From(t, Stats.Standardize(t.Audio), UseContext ? ArtistCtx.GetValueOrDefault(t.ArtistKey) : null);
}

public sealed class SimUser
{
    readonly SimWorld _w;
    readonly List<double[]> _likes;
    readonly Dictionary<string, double> _artistQuirk = new();
    readonly double _popPref;
    public readonly Dictionary<string, double> Utility = new();
    readonly double _q50, _q75, _q90, _q97;
    public readonly double BangerBar;

    public SimUser(SimWorld w, IEnumerable<int> styles)
    {
        _w = w;
        _likes = styles.Select(s => w.Centers[s].Select(x => x + 0.5 * w.N()).ToArray()).ToList();
        _popPref = w.Rng.NextDouble();
        foreach (var t in w.Tracks)
        {
            if (!_artistQuirk.TryGetValue(t.ArtistId, out var q)) _artistQuirk[t.ArtistId] = q = 0.2 * w.N();
            var h = w.Hidden[t.Key];
            double u = _likes.Max(c => Math.Exp(-Dist2(h, c) / (2 * 2.2 * 2.2))) + q - 0.15 * Math.Abs(t.Popularity - _popPref);
            Utility[t.Key] = u;
        }
        var sorted = Utility.Values.OrderBy(x => x).ToArray();
        double Q(double p) => sorted[(int)(p * (sorted.Length - 1))];
        (_q50, _q75, _q90, _q97) = (Q(0.5), Q(0.75), Q(0.9), Q(0.97));
        BangerBar = Q(0.92);
    }

    public double Quantile(double p) { var s = Utility.Values.OrderBy(x => x).ToArray(); return s[(int)(p * (s.Length - 1))]; }
    public bool Banger(Track t) => Utility[t.Key] >= BangerBar;

    public (Vote v, int rt) React(Track t)
    {
        double u = Utility[t.Key] + 0.07 * _w.N();
        Vote v = u > _q97 ? (_w.Rng.NextDouble() < 0.5 ? Vote.Hooked : Vote.Love)
               : u > _q90 ? Vote.Love : u > _q75 ? Vote.Keep : u > _q50 ? Vote.NotThis
               : _w.Rng.NextDouble() < 0.25 ? Vote.KillGenre : Vote.NotThis;
        double extremeness = u > _q90 || u < _q50 ? 1 : 0.3;
        int rt = (int)Math.Clamp(700 + 2600 * (1 - extremeness) + 400 * _w.N(), 250, 6000);
        return (v, rt);
    }

    static double Dist2(double[] a, double[] b) { double s = 0; for (int i = 0; i < a.Length; i++) s += (a[i] - b[i]) * (a[i] - b[i]); return s; }
}

/// <summary>Runs sessions with a given algorithm and scores the resulting playlists.</summary>
public static class Simulator
{
    public enum Algo { Random, Classic, TasteMap }
    /// <summary>Radio = share of the first 16 samples taken by the single most common genre ("feels like a radio station").</summary>
    public sealed record Result(double Precision, double Fun, double Radio = 0);

    const int Samples = 32, Playlist = 30, PoolSize = 150, CandidateSize = 600;

    /// <summary>One listener, several sessions in a row (history carries over). Returns per-session results.</summary>
    public static List<Result> Solo(SimWorld w, SimUser u, Algo algo, int sessions, int seed)
    {
        var rng = new Random(seed);
        var seen = new HashSet<string>();
        var classic = new PreferenceModel();
        var history = new List<(Track t, Vote v, int rt, int run)>();
        var s = new Settings();
        var results = new List<Result>();
        for (int run = 0; run < sessions; run++)
        {
            var pool = w.Tracks.Where(t => !seen.Contains(t.Key)).OrderBy(_ => rng.Next()).Take(PoolSize).ToList();
            var votes = new List<(Track t, Vote v, int rt)>();
            int positives = 0;
            while (votes.Count < Samples && pool.Count > 0)
            {
                var batch = NextBatch(w, algo, pool, 2, classic, history, votes, run, s, rng, new[] { u }.Length);
                foreach (var t in batch)
                {
                    pool.Remove(t); seen.Add(t.Key);
                    var (v, rt) = u.React(t);
                    votes.Add((t, v, rt));
                    if (v is Vote.Keep or Vote.Love or Vote.Hooked) positives++;
                    classic.ApplyVote(t, v, rt, 4000, Mood.Any);
                    if (votes.Count >= Samples) break;
                }
            }
            history.AddRange(votes.Select(x => (x.t, x.v, x.rt, run)));
            var candidates = w.Tracks.Where(t => !seen.Contains(t.Key)).OrderBy(_ => rng.Next()).Take(CandidateSize)
                .Concat(votes.Where(x => x.v is Vote.Keep or Vote.Love or Vote.Hooked).Select(x => x.t)).ToList();
            var playlist = BuildPlaylist(w, algo, candidates, classic, history, run, s, rng);
            var first = votes.Take(16).Select(v => v.t.Genres.FirstOrDefault()).ToList();
            double radio = first.Count == 0 ? 0 : first.GroupBy(g => g).Max(g => g.Count()) / (double)first.Count;
            results.Add(new Result(playlist.Count(u.Banger) / (double)Playlist, positives / (double)votes.Count, radio));
        }
        return results;
    }

    static List<Track> NextBatch(SimWorld w, Algo algo, List<Track> pool, int n, PreferenceModel classic,
        List<(Track t, Vote v, int rt, int run)> history, List<(Track t, Vote v, int rt)> current, int run, Settings s, Random rng, int _)
    {
        switch (algo)
        {
            case Algo.Random: return pool.Take(n).ToList();
            case Algo.Classic: return new Selector(rng).Pick(pool, n, new[] { classic }, Mood.Any, s, current.TakeLast(6).Select(x => x.t));
            default:
                var gp = Gp(w, history, current, run, s);
                var ctx = new Acquisition.Context(current.Count / (double)Samples, s.Adventure, Playlist,
                    current.Select(x => x.v is Vote.Keep or Vote.Love or Vote.Hooked).ToList(), history.Count,
                    current.TakeLast(Acquisition.GenreWindow).Select(x => (IReadOnlySet<int>)x.t.Genres).ToList(), s.Range, rng);
                return Acquisition.Pick(pool, n, new[] { gp }, w.ItemOf, ctx).picks;
        }
    }

    static TasteGP Gp(SimWorld w, IEnumerable<(Track t, Vote v, int rt, int run)> history, IEnumerable<(Track t, Vote v, int rt)> current, int run, Settings s) =>
        TasteGP.Fitted(history.Select(h => (h.t, h.v, h.rt, ago: run - h.run)).Concat(current.Select(c => (c.t, c.v, c.rt, ago: 0)))
                .Select(o => new TasteGP.Obs(w.ItemOf(o.t), TasteGP.Reward(o.v), TasteGP.Noise(o.v, o.rt, 4000, o.ago), Mood.Any)),
            TasteService.Prior(s), Mood.Any);   // same model selection as the app

    static List<Track> BuildPlaylist(SimWorld w, Algo algo, List<Track> candidates, PreferenceModel classic,
        List<(Track t, Vote v, int rt, int run)> history, int run, Settings s, Random rng)
    {
        switch (algo)
        {
            case Algo.Random: return candidates.Take(Playlist).ToList();
            case Algo.Classic:
            {
                // Same as the app: this session's liked samples first, then the best of the rest by mean score.
                var liked = history.Where(h => h.run == run && h.v is Vote.Keep or Vote.Love or Vote.Hooked)
                    .OrderByDescending(h => h.v is Vote.Love or Vote.Hooked).Select(h => h.t).Take(Playlist).ToList();
                var rest = new Selector(rng).Pick(candidates.Where(c => !liked.Contains(c)), Playlist - liked.Count, new[] { classic }, Mood.Any, s, liked, sampled: false);
                return liked.Concat(rest).ToList();
            }
            default:
            {
                var gp = Gp(w, history, Array.Empty<(Track, Vote, int)>(), run, s);
                return PlaylistRanker.Rank(candidates.Select(c => (c, w.ItemOf(c))).ToList(), new[] { gp }, Playlist).Select(x => x.t).ToList();
            }
        }
    }

    // ---------------- two listeners ----------------
    public sealed record DuoResult(double Precision, double BothLikedRate);

    /// <summary>Two listeners who share one of their two favourite styles converge over sessions.</summary>
    public static List<DuoResult> Duo(SimWorld w, SimUser a, SimUser b, Algo algo, int sessions, int seed, double jointQ = 0.85)
    {
        var rng = new Random(seed);
        var seen = new HashSet<string>();
        var ca = new PreferenceModel(); var cb = new PreferenceModel();
        var ha = new List<(Track t, Vote v, int rt, int run)>(); var hb = new List<(Track t, Vote v, int rt, int run)>();
        var s = new Settings();
        double barA = a.Quantile(jointQ), barB = b.Quantile(jointQ);
        bool JointBanger(Track t) => a.Utility[t.Key] >= barA && b.Utility[t.Key] >= barB;
        var results = new List<DuoResult>();
        for (int run = 0; run < sessions; run++)
        {
            var pool = w.Tracks.Where(t => !seen.Contains(t.Key)).OrderBy(_ => rng.Next()).Take(PoolSize).ToList();
            var cur = new List<(Track t, Vote va, int ra, Vote vb, int rb)>();
            int both = 0;
            while (cur.Count < Samples && pool.Count > 0)
            {
                List<Track> batch;
                if (algo == Algo.Random) batch = pool.Take(2).ToList();
                else if (algo == Algo.Classic) batch = new Selector(rng).Pick(pool, 2, new[] { ca, cb }, Mood.Any, s, cur.TakeLast(6).Select(x => x.t));
                else
                {
                    var ga = Gp(w, ha, cur.Select(x => (x.t, x.va, x.ra)), run, s);
                    var gb = Gp(w, hb, cur.Select(x => (x.t, x.vb, x.rb)), run, s);
                    var ctx = new Acquisition.Context(cur.Count / (double)Samples, s.Adventure, 20,
                        cur.Select(x => Pos(x.va) && Pos(x.vb)).ToList(), Math.Min(ha.Count, hb.Count),
                        cur.TakeLast(Acquisition.GenreWindow).Select(x => (IReadOnlySet<int>)x.t.Genres).ToList(), s.Range, rng);
                    batch = Acquisition.Pick(pool, 2, new[] { ga, gb }, w.ItemOf, ctx).picks;
                }
                foreach (var t in batch)
                {
                    pool.Remove(t); seen.Add(t.Key);
                    var (va, ra) = a.React(t); var (vb, rb) = b.React(t);
                    cur.Add((t, va, ra, vb, rb));
                    ca.ApplyVote(t, va, ra, 4000, Mood.Any); cb.ApplyVote(t, vb, rb, 4000, Mood.Any);
                    if (Pos(va) && Pos(vb)) both++;
                    if (cur.Count >= Samples) break;
                }
            }
            ha.AddRange(cur.Select(x => (x.t, x.va, x.ra, run))); hb.AddRange(cur.Select(x => (x.t, x.vb, x.rb, run)));
            var bothLiked = cur.Where(x => Pos(x.va) && Pos(x.vb)).Select(x => x.t).ToList();
            var candidates = w.Tracks.Where(t => !seen.Contains(t.Key)).OrderBy(_ => rng.Next()).Take(CandidateSize).Concat(bothLiked).ToList();
            List<Track> playlist;
            if (algo == Algo.Random) playlist = candidates.Take(20).ToList();
            else if (algo == Algo.Classic)
            {
                var liked = bothLiked.Take(20).ToList();
                playlist = liked.Concat(new Selector(rng).Pick(candidates.Where(c => !liked.Contains(c)), 20 - liked.Count, new[] { ca, cb }, Mood.Any, s, liked, sampled: false)).ToList();
            }
            else
            {
                var ga = Gp(w, ha, Array.Empty<(Track, Vote, int)>(), run, s); var gb = Gp(w, hb, Array.Empty<(Track, Vote, int)>(), run, s);
                playlist = PlaylistRanker.Rank(candidates.Select(c => (c, w.ItemOf(c))).ToList(), new[] { ga, gb }, 20).Select(x => x.t).ToList();
            }
            results.Add(new DuoResult(playlist.Count(JointBanger) / 20.0, both / (double)cur.Count));
        }
        return results;
    }

    static bool Pos(Vote v) => v is Vote.Keep or Vote.Love or Vote.Hooked;

    /// <summary>Full report: average over many simulated listeners and pairs.</summary>
    public static string Report(int listeners = 30, int pairs = 20, int sessions = 3, int seed = 1)
    {
        var sb = new System.Text.StringBuilder();
        var w = new SimWorld(seed);
        sb.AppendLine($"Simulated catalog: {w.Tracks.Count} songs, {SimWorld.Styles} styles; {Samples} samples per session; playlist {Playlist} (duo 20).");
        sb.AppendLine("Banger rate = share of the playlist in the listener's top 8% of the catalog (random ≈ 8%).");
        sb.AppendLine();
        sb.AppendLine("SOLO          session 1          session 2          session 3      (banger rate · fun = liked while sampling)");
        foreach (var algo in Enum.GetValues<Algo>())
        {
            var all = Enumerable.Range(0, listeners).Select(i =>
            {
                var styles = Enumerable.Range(0, SimWorld.Styles).OrderBy(_ => w.Rng.Next()).Take(2);
                var u = new SimUser(w, styles);
                return Solo(w, u, algo, sessions, seed * 1000 + i);
            }).ToList();
            sb.Append($"{algo,-10}");
            for (int r = 0; r < sessions; r++)
                sb.Append($"   {all.Average(x => x[r].Precision),6:P0} · fun {all.Average(x => x[r].Fun),4:P0}");
            sb.Append($"   radio(s1) {all.Average(x => x[0].Radio):P0}");
            sb.AppendLine();
        }
        // Robustness: how much depends on the sound fingerprint being informative?
        foreach (var (label, noise, strip, ctx) in new[] {
            ("TasteMap without playlists", 0.6, false, false),
            ("TasteMap, sound 5x noisier", 3.0, false, true), ("  …and without playlists", 3.0, false, false),
            ("TasteMap, no sound at all", 0.6, true, true), ("  …and without playlists", 0.6, true, false) })
        {
            var w2 = new SimWorld(seed, audioNoise: noise) { UseContext = ctx };
            if (strip) foreach (var t in w2.Tracks) t.Audio = null;
            var all = Enumerable.Range(0, listeners).Select(i =>
            {
                var styles = Enumerable.Range(0, SimWorld.Styles).OrderBy(_ => w2.Rng.Next()).Take(2);
                return Solo(w2, new SimUser(w2, styles), Algo.TasteMap, sessions, seed * 1000 + i);
            }).ToList();
            sb.Append($"{label,-30}");
            for (int r = 0; r < sessions; r++) sb.Append($" {all.Average(x => x[r].Precision),5:P0}");
            sb.AppendLine();
        }
        sb.AppendLine();
        sb.AppendLine("CONVERGE      session 1          session 2          session 3      (joint banger rate · both-liked while sampling)");
        foreach (var algo in Enum.GetValues<Algo>())
        {
            var all = Enumerable.Range(0, pairs).Select(i =>
            {
                var st = Enumerable.Range(0, SimWorld.Styles).OrderBy(_ => w.Rng.Next()).Take(3).ToArray();
                var a = new SimUser(w, new[] { st[0], st[1] }); var b = new SimUser(w, new[] { st[1], st[2] });
                return Duo(w, a, b, algo, sessions, seed * 2000 + i);
            }).ToList();
            sb.Append($"{algo,-10}");
            for (int r = 0; r < sessions; r++)
                sb.Append($"   {all.Average(x => x[r].Precision),6:P0} · both {all.Average(x => x[r].BothLikedRate),4:P0}");
            sb.AppendLine();
        }
        return sb.ToString();
    }
}
