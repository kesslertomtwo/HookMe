namespace HookMe.Tests;

public static class TasteGpTests
{
    static Item I(string key, double[] audio, int genre = 1, string artist = "a") =>
        new(key, audio, new HashSet<int> { genre }, artist, 0.5, 2010, Lang.Unknown);

    static readonly Func<Item, double> Zero = _ => 0;

    [Test] public static void Learns_near_votes_and_stays_unsure_far_away()
    {
        var near = new[] { 1.0, 1, 1, 1 }; var far = new[] { -3.0, -3, -3, -3 };
        var gp = new TasteGP(new[] { new TasteGP.Obs(I("x", near), 1, 0.05, Mood.Any) }, Zero, Mood.Any);
        var (muNear, sdNear) = gp.Predict(I("y", new[] { 1.1, 0.9, 1, 1 }, artist: "b"));
        var (muFar, sdFar) = gp.Predict(I("z", far, genre: 2, artist: "c"));
        Assert.True(muNear > 0.4, $"near {muNear:F2}"); Assert.True(Math.Abs(muFar) < 0.1, $"far {muFar:F2}");
        Assert.True(sdFar > sdNear);
    }

    [Test] public static void Fantasizing_shrinks_uncertainty_but_not_the_mean()
    {
        var gp = new TasteGP(Array.Empty<TasteGP.Obs>(), _ => 0.1, Mood.Any);
        var x = I("x", new[] { 0.0, 0, 0, 0 });
        var after = gp.Fantasize(x);
        Assert.Near(gp.Predict(x).mu, after.Predict(x).mu, 1e-6);
        Assert.True(after.Predict(x).sd < gp.Predict(x).sd * 0.6);
    }

    [Test] public static void Fast_votes_count_more_and_old_sessions_fade()
    {
        Assert.True(TasteGP.Noise(Vote.Love, 500, 4000, 0) < TasteGP.Noise(Vote.Love, 3500, 4000, 0));
        Assert.True(TasteGP.Noise(Vote.Love, 500, 4000, 5) > TasteGP.Noise(Vote.Love, 500, 4000, 0));
        Assert.True(TasteGP.Noise(Vote.Skip, 0, 4000, 0) > TasteGP.Noise(Vote.NotThis, 4000, 4000, 0));
        Assert.True(TasteGP.Reward(Vote.Hooked) > TasteGP.Reward(Vote.Love) && TasteGP.Reward(Vote.KillGenre) < TasteGP.Reward(Vote.NotThis));
    }

    [Test] public static void Mood_evidence_counts_less_in_other_moods()
    {
        var x = I("x", new[] { 0.0, 0, 0, 0 });
        var obs = new[] { new TasteGP.Obs(x, 1, 0.05, Mood.HighBright) };
        double same = new TasteGP(obs, Zero, Mood.HighBright).Predict(x).mu, other = new TasteGP(obs, Zero, Mood.LowDark).Predict(x).mu;
        Assert.True(same > other && other > 0.3);
    }

    [Test] public static void Kernel_choice_follows_what_explains_the_votes()
    {
        // Votes follow the sound (first coordinate) exactly; labels are random. The sound-heavy mix should win.
        var rng = new Random(4);
        var obs = Enumerable.Range(0, 30).Select(i =>
        {
            var a = new[] { rng.NextDouble() * 4 - 2, rng.NextDouble(), rng.NextDouble(), rng.NextDouble() };
            return new TasteGP.Obs(I($"k{i}", a, genre: rng.Next(3), artist: $"r{i}"), a[0] > 0 ? 0.8 : -0.6, 0.05, Mood.Any);
        }).ToList();
        var fitted = TasteGP.Fitted(obs, Zero, Mood.Any);
        Assert.True(fitted.Kernel.AudioVar >= 0.55, $"chose audio {fitted.Kernel.AudioVar} meta {fitted.Kernel.MetaVar}");
        Assert.True(TasteGP.Fitted(obs.Take(5), Zero, Mood.Any).Kernel.AudioVar == 0.55, "too few votes: default mix");
    }

    [Test] public static void Crowd_context_links_artists_that_share_playlists()
    {
        var c1 = ContextSignals.Normalized(new ArtistCtx { F = { ["pl:1"] = 1, ["pl:2"] = 1 } })!;
        var c2 = ContextSignals.Normalized(new ArtistCtx { F = { ["pl:2"] = 1, ["pl:3"] = 1 } })!;
        var c3 = ContextSignals.Normalized(new ArtistCtx { F = { ["pl:9"] = 1 } })!;
        Assert.Near(0.5, ContextSignals.Cosine(c1, c2), 1e-9); Assert.Equal(0.0, ContextSignals.Cosine(c1, c3));
        Assert.Equal(null, ContextSignals.Normalized(new ArtistCtx()));
        Item X(string k, string artist, IReadOnlyDictionary<string, double> ctx) => new(k, null, new HashSet<int>(), artist, 0.5, null, Lang.Unknown, ctx);
        var gp = new TasteGP(new[] { new TasteGP.Obs(X("liked", "a1", c1), 1, 0.05, Mood.Any) }, Zero, Mood.Any);
        Assert.True(gp.Predict(X("q", "a2", c2)).mu > gp.Predict(X("r", "a3", c3)).mu + 0.05, "shared playlists = similar");
    }
}

public static class AcquisitionTests
{
    [Test] public static void Phases_probe_guard_explore_focus()
    {
        var none = new List<bool>();
        Assert.Equal(Acquisition.Phase.Probe, Acquisition.PhaseFor(new(0.05, 0.35, 30, none, 0)));
        Assert.Equal(Acquisition.Phase.Focus, Acquisition.PhaseFor(new(0.05, 0.35, 30, none, 500)), "lots of history: little probing");
        Assert.Equal(Acquisition.Phase.Guard, Acquisition.PhaseFor(new(0.6, 0.35, 30, new List<bool> { true, false, false, false, true, false, false, false }, 0)));
        Assert.Equal(Acquisition.Phase.Explore, Acquisition.PhaseFor(new(0.6, 0.35, 30, Enumerable.Repeat(true, 6).ToList(), 0)));
        Assert.True(Acquisition.ProbeFraction(1, 0) > Acquisition.ProbeFraction(0, 0));
    }

    [Test] public static void Joint_value_is_held_back_by_the_less_happy_listener()
    {
        var eq = Acquisition.Joint(new[] { (0.6, 0.1), (0.6, 0.1) });
        Assert.Near(0.6, eq.mu, 1e-9);
        var split = Acquisition.Joint(new[] { (0.9, 0.1), (-0.5, 0.3) });
        Assert.True(split.mu < -0.3, $"{split.mu:F2}");
        Assert.True(split.sd > 0.2, "uncertainty of the unhappy listener dominates");
    }

    [Test] public static void Batch_picks_spread_out_and_guard_plays_a_safe_bet()
    {
        Item I(string k, double x) => new(k, new[] { x, 0, 0, 0 }, new HashSet<int> { 1 }, k, 0.5, null, Lang.Unknown);
        var pool = Enumerable.Range(0, 20).Select(i => T.Track($"t{i}", 1, $"art{i}")).ToList();
        Item Of(Track t) => I(t.Key, int.Parse(t.Key[1..]) / 4.0);
        var liked = new TasteGP.Obs(I("seed", 4.75), 1, 0.05, Mood.Any);   // listener loves the far end (t19)
        var gp = new TasteGP(new[] { liked }, _ => 0, Mood.Any);
        var (probe, _) = Acquisition.Pick(pool, 3, new[] { gp }, Of, new(0.0, 0.35, 30, new List<bool>(), 0));
        Assert.Equal(3, probe.Select(p => p.Key).Distinct().Count());
        var xs = probe.Select(p => int.Parse(p.Key[1..])).OrderBy(x => x).ToList();
        Assert.True(xs[^1] - xs[0] >= 6, "probes spread across the space: " + string.Join(",", xs));
        var (guard, phase) = Acquisition.Pick(pool, 1, new[] { gp }, Of, new(0.6, 0.35, 30, new List<bool> { false, false, false, false }, 0));
        Assert.Equal(Acquisition.Phase.Guard, phase);
        Assert.True(int.Parse(guard[0].Key[1..]) >= 17, "guard plays near the known love: " + guard[0].Key);
    }

    [Test] public static void One_like_does_not_turn_the_run_into_a_radio_station()
    {
        Assert.Equal(4, Acquisition.GenreCap(0)); Assert.Equal(3, Acquisition.GenreCap(0.5)); Assert.Equal(2, Acquisition.GenreCap(1));
        // Reggae (genre 1) sits right next to the one song you liked; R&B (genre 2) is further away.
        var pool = Enumerable.Range(0, 10).Select(i => T.Track($"r{i}", 1, $"reg{i}"))
            .Concat(Enumerable.Range(0, 10).Select(i => T.Track($"b{i}", 2, $"rnb{i}"))).ToList();
        Item Of(Track t) => new(t.Key, new[] { t.Key[0] == 'r' ? 4.0 : 2.5, 0, 0, 0 }, t.Genres, t.Key, 0.5, null, Lang.Unknown);
        var gp = new TasteGP(new[] { new TasteGP.Obs(Of(pool[0]) with { Key = "seed" }, 1, 0.05, Mood.Any) }, _ => 0, Mood.Any);
        var ctx = new Acquisition.Context(0.6, 0.35, 30, new List<bool> { false, false, false, false }, 0);
        IReadOnlySet<int> reggae = new HashSet<int> { 1 }, rnb = new HashSet<int> { 2 };
        var (picks, _) = Acquisition.Pick(pool, 2, new[] { gp }, Of, ctx with { RecentGenres = new[] { reggae, reggae }, Range = 1 });
        Assert.True(picks.All(p => p.Key.StartsWith("b")), "two reggae in the last 8 caps reggae at 'all over the map': " + string.Join(",", picks.Select(p => p.Key)));
        var (other, _) = Acquisition.Pick(pool, 2, new[] { gp }, Of, ctx with { RecentGenres = new[] { rnb, rnb }, Range = 1 });
        Assert.True(other.All(p => p.Key.StartsWith("r")), "and the same for R&B: " + string.Join(",", other.Select(p => p.Key)));
    }

    [Test] public static void Overlap_is_high_for_twins_low_for_opposites()
    {
        Item I(string k, double x) => new(k, new[] { x, 0, 0, 0 }, new HashSet<int>(), k, 0.5, null, Lang.Unknown);
        var refs = Enumerable.Range(0, 40).Select(i => I($"r{i}", i / 5.0 - 4)).ToList();
        TasteGP Likes(double where) => new(new[] { new TasteGP.Obs(I("a", where), 1, 0.02, Mood.Any), new TasteGP.Obs(I("b", -where), -0.8, 0.02, Mood.Any) }, _ => -0.2, Mood.Any);
        var (twins, sharedT) = Acquisition.Overlap(Likes(3), Likes(3), refs);
        var (opp, sharedO) = Acquisition.Overlap(Likes(3), Likes(-3), refs);
        Assert.True(twins > 0.9 && opp < twins - 0.4, $"twins {twins:F2} opposites {opp:F2}");
        Assert.True(sharedT > sharedO);
    }
}

public static class RankerTests
{
    [Test] public static void Confident_diverse_ranking_and_flow_order()
    {
        Item I(string k, double x, string artist) => new(k, new[] { x, 0, 0, 0 }, new HashSet<int>(), artist, 0.5, null, Lang.Unknown);
        var obs = new[] { new TasteGP.Obs(I("seed", 0, "s"), 1, 0.02, Mood.Any) };
        var gp = new TasteGP(obs, _ => -0.2, Mood.Any);
        var cands = Enumerable.Range(0, 12).Select(i => (T.Track($"c{i}", 1, i < 6 ? "same" : $"a{i}") with { Artist = i < 6 ? "Same" : $"Artist {i}" },
            I($"c{i}", i * 0.1, i < 6 ? "same" : $"artist{i}"))).ToList();
        var ranked = PlaylistRanker.Rank(cands, new[] { gp }, 6);
        Assert.Equal(6, ranked.Count);
        Assert.True(ranked.Count(r => r.t.Artist == "Same") <= 2, "at most two per artist");

        var items = Enumerable.Range(0, 9).Select(i => (k: $"s{i}", intensity: (double?)i, artist: $"a{i % 3}")).ToList();
        var order = PlaylistRanker.Sequence(items, x => x.intensity, x => x.artist);
        int peak = order.FindIndex(x => x.intensity == 8);
        Assert.True(peak >= 4 && peak <= 7, $"peak at {peak}");
        Assert.True(order[0].intensity <= 3, "opens gently");
        for (int i = 1; i < order.Count; i++) Assert.True(order[i].artist != order[i - 1].artist || i == order.Count - 1, "no back-to-back artist");
    }

    [Test] public static void Sounds_like_names_the_nearest_song_you_loved()
    {
        Item I(string k, double x) => new(k, new[] { x, 0, 0, 0 }, new HashSet<int>(), k, 0.5, null, Lang.Unknown);
        var gp = new TasteGP(new[] { new TasteGP.Obs(I("loved", 0), 0.75, 0.05, Mood.Any), new TasteGP.Obs(I("meh", 3), -0.5, 0.05, Mood.Any) }, _ => 0, Mood.Any);
        var why = PlaylistRanker.SoundsLike(I("new", 0.1), gp, k => k == "loved" ? T.Track("loved", 1, "x") with { Title = "Glass", Artist = "Muse" } : null);
        Assert.Equal("Sounds like Glass by Muse, which you loved", why);
        Assert.Equal(null, PlaylistRanker.SoundsLike(I("new", 9), gp, _ => null));
    }
}

public static class FingerprintStoreTests
{
    [Test] public static void Audio_is_validated_standardized_and_queued()
    {
        var store = new AppStore(Tmp.Dir());
        store.Tracks["a"] = T.Track("a", 1, "x"); store.Tracks["b"] = T.Track("b", 1, "y");
        Assert.False(store.SetAudio("a", new float[5]), "wrong length");
        Assert.False(store.SetAudio("a", Enumerable.Repeat(float.NaN, 28).ToArray()), "not finite");
        Assert.False(store.SetAudio("zzz", new float[28]), "unknown track");
        Assert.True(store.SetAudio("a", Enumerable.Range(0, 28).Select(i => (float)i).ToArray()));
        Assert.True(store.SetAudio("b", Enumerable.Range(0, 28).Select(i => (float)(i + 2)).ToArray()));
        Assert.Equal(2L, store.AudioStats.N);
        store.SetAudio("b", Enumerable.Range(0, 28).Select(i => (float)(i + 2)).ToArray());
        Assert.Equal(2L, store.AudioStats.N, "re-posting doesn't double count");
        var z = store.AudioStats.Standardize(store.Tracks["a"].Audio)!;
        Assert.Near(-0.707, z[0], 0.01);
        var taste = new TasteService(store);
        Assert.True(taste.ItemOf(store.Tracks["a"]).Audio != null);
        store.Tracks["a"].AudioVersion = 99;
        Assert.Equal(null, taste.ItemOf(store.Tracks["a"]).Audio, "stale fingerprint version is ignored");
    }
}

public static class SignalsTests
{
    [Test] public static void Playlist_titles_become_words_and_lastfm_parses()
    {
        Assert.Equal("chill,beats,study", string.Join(",", ContextSignals.Words("Chill Beats to Study 2025 | The Best Mix")));
        using var sim = System.Text.Json.JsonDocument.Parse("""{"similarartists":{"artist":[{"name":"Muse","match":"0.83"},{"name":"","match":"1"}]}}""");
        var s = LastFm.ParseSimilar(sim.RootElement);
        Assert.Equal(1, s.Count); Assert.Near(0.83, s[0].Item2, 1e-9);
        using var tags = System.Text.Json.JsonDocument.Parse("""{"toptags":{"tag":[{"name":"Rock","count":100},{"name":"seen live","count":2}]}}""");
        var t = LastFm.ParseTags(tags.RootElement);
        Assert.Equal("rock", t.Single().Item1);
    }

    [Test] public static async Task Enrich_stores_playlists_once_and_neighbors_come_back()
    {
        var store = new AppStore(Tmp.Dir());
        var demo = new DemoCatalog("http://x");
        var sig = new ContextSignals(store, demo, null);
        int n = await sig.EnrichAsync(new[] { ("popacta", "132-0", "Pop Act A"), ("popactb", "132-1", "Pop Act B"), ("popactc", "132-2", "Pop Act C") }, 10, default);
        Assert.Equal(3, n);
        Assert.Equal(0, await sig.EnrichAsync(new[] { ("popacta", "132-0", "Pop Act A") }, 10, default), "fresh context isn't refetched");
        var a = ContextSignals.Normalized(store.ArtistContext["popacta"])!; var b = ContextSignals.Normalized(store.ArtistContext["popactb"])!;
        var c = ContextSignals.Normalized(store.ArtistContext["popactc"])!;
        Assert.True(ContextSignals.Cosine(a, b) > ContextSignals.Cosine(a, c), "A and B share their 'pair' playlist");
        Assert.True(store.ArtistContext["popacta"].F.ContainsKey("w:late"));
        var near = await sig.PlaylistNeighborsAsync("popacta", "Pop Act A", new[] { 132 }, 2, default);
        Assert.True(near.Count > 0 && near.All(t => t.Source.StartsWith("playlist:") && t.SeedArtist == "Pop Act A"));
    }
}

public static class SimulatorRegressionTests
{
    /// <summary>Guards the algorithm: on a small simulated world the taste map must beat the classic picker clearly.</summary>
    [Test] public static void Taste_map_beats_classic_by_a_wide_margin()
    {
        var w = new SimWorld(11, tracks: 1200);
        double classic = 0, taste = 0;
        for (int i = 0; i < 6; i++)
        {
            var st = Enumerable.Range(0, SimWorld.Styles).OrderBy(_ => w.Rng.Next()).Take(2).ToArray();
            var u = new SimUser(w, st);
            classic += Simulator.Solo(w, u, Simulator.Algo.Classic, 1, 500 + i)[0].Precision;
            taste += Simulator.Solo(w, u, Simulator.Algo.TasteMap, 1, 500 + i)[0].Precision;
        }
        Assert.True(taste > 2.5 * classic && taste / 6 > 0.35, $"taste {taste / 6:P0} vs classic {classic / 6:P0}");
    }
}
