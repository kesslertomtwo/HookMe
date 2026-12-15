using Microsoft.Extensions.Logging.Abstractions;

namespace HookMe.Tests;

public static class HookedVoteTests
{
    [Test] public static void Hooked_is_a_stronger_love()
    {
        var a = new PreferenceModel(); var b = new PreferenceModel();
        a.ApplyVote(T.Track("x", 1, "art"), Vote.Hooked, 800, 4000, Mood.Any);
        b.ApplyVote(T.Track("x", 1, "art"), Vote.Love, 800, 4000, Mood.Any);
        Assert.True(a.Get("*", "a:artistart")!.Mean > b.Get("*", "a:artistart")!.Mean);
        Assert.True(a.HookedTracks.Contains("x") && a.Loved.Contains("x") && a.Kept.Contains("x"));
    }

    [Test] public static void Reward_prefers_hooks_fast_loves_and_replays()
    {
        Assert.Equal(1.0, HookTuning.Reward(Vote.Hooked, 3000, 4000, 0));
        Assert.True(HookTuning.Reward(Vote.Love, 500, 4000, 0) > HookTuning.Reward(Vote.Love, 3500, 4000, 0));
        Assert.True(HookTuning.Reward(Vote.Love, 2000, 4000, 0) > HookTuning.Reward(Vote.Keep, 2000, 4000, 0));
        Assert.True(HookTuning.Reward(Vote.Keep, 2000, 4000, 2) > HookTuning.Reward(Vote.Keep, 2000, 4000, 0));
        Assert.Equal(null, HookTuning.Reward(Vote.NotThis, 500, 4000, 0), "dislikes don't judge the window");
    }
}

public static class HookLearningTests
{
    static Dictionary<string, double> F(double repeat, double energy) => new()
    { ["repeat"] = repeat, ["energy"] = energy, ["lift"] = 0.5, ["activity"] = 0.5, ["bright"] = 0.5 };

    [Test] public static void Weights_move_toward_features_of_windows_that_land()
    {
        var h = new HookTuning();
        double before = h.Weights["repeat"];
        // Repetitive windows get fast hooks; loud non-repetitive ones get slow keeps.
        for (int i = 0; i < 40; i++)
        {
            h.Record(new PlayInfo(10, "v2", F(0.95, 0.3)), Vote.Hooked, 600, 4000);
            h.Record(new PlayInfo(10, "v2", F(0.1, 0.95)), Vote.Keep, 3800, 4000);
        }
        Assert.True(h.Weights["repeat"] > before + 0.05, $"repeat {before:F2} -> {h.Weights["repeat"]:F2}");
        Assert.True(h.Weights["energy"] < 0.2);
        Assert.Near(1.0, h.Weights.Values.Sum(), 1e-9);
        Assert.True(h.Weights.Values.All(w => w >= HookTuning.MinWeight * 0.5));
    }

    [Test] public static void Only_v2_windows_train_and_dislikes_only_count_as_samples()
    {
        var h = new HookTuning();
        var w0 = new Dictionary<string, double>(h.Weights);
        h.Record(new PlayInfo(5, "v1", F(1, 1)), Vote.Hooked, 500, 4000);
        h.Record(new PlayInfo(5, "crowd", null), Vote.Love, 500, 4000);
        h.Record(new PlayInfo(5, "v2", F(1, 1)), Vote.NotThis, 500, 4000);
        Assert.True(w0.All(kv => Math.Abs(h.Weights[kv.Key] - kv.Value) < 1e-12), "weights untouched");
        Assert.Equal(1, h.Stats["v1"].Hooked);
        Assert.Equal(1, h.Stats["v2"].Samples); Assert.Equal(0, h.Stats["v2"].Positives);
        Assert.Equal(0.0, h.Stats["v2"].Score);
        h.Record(new PlayInfo(5, null, null), Vote.Love, 500, 4000);
        Assert.Equal(3, h.Stats.Count, "no picker = not counted");
    }
}

public static class SimilarityTests
{
    static PreferenceModel Taste(params (int genre, Vote v)[] votes)
    {
        var m = new PreferenceModel();
        int i = 0;
        foreach (var (g, v) in votes) m.ApplyVote(T.Track($"t{i++}", g, $"art{g}-{i % 2}"), v, 900, 4000, Mood.Any);
        return m;
    }

    [Test] public static void Alike_listeners_score_high_opposites_zero_strangers_zero()
    {
        var rockFan = Taste((1, Vote.Love), (1, Vote.Love), (2, Vote.KillGenre), (3, Vote.Keep));
        var rockFan2 = Taste((1, Vote.Keep), (1, Vote.Love), (2, Vote.KillGenre), (3, Vote.Love));
        var opposite = Taste((1, Vote.KillGenre), (2, Vote.Love), (2, Vote.Love), (3, Vote.NotThis));
        var stranger = Taste((9, Vote.Love));
        double alike = Similarity.Between(rockFan, rockFan2);
        Assert.True(alike > 0.3, $"alike {alike:F2}");
        Assert.True(Similarity.Between(rockFan, opposite) < 0.05);
        Assert.Equal(0.0, Similarity.Between(rockFan, stranger));
        Assert.Near(alike, Similarity.Between(rockFan2, rockFan), 1e-12, "symmetric");
    }
}

public static class CrowdHookTests
{
    static (AppStore store, SessionService ss, ClipCache cache, Prefetcher pf, Dictionary<int, string> names) Rig()
    {
        var store = new AppStore(Tmp.Dir());
        var cat = new DemoCatalog("http://demo");
        var http = new HttpClient(new FakeHttp(r => FakeHttp.Bytes(DemoCatalog.Wav(r.RequestUri!.Segments[^1]), "audio/wav")));
        var cache = new ClipCache(store, http, cat, null);
        var disc = new Discovery(cat, store, new Random(3));
        var pf = new Prefetcher(store, disc, cache, NullLogger<Prefetcher>.Instance);
        var ss = new SessionService(store, pf, cache, disc, new PlaylistBuilder(cat, store));
        store.Profiles.Add(new Profile { Id = "partner", Name = "Partner" });
        foreach (var p in store.Profiles) p.Settings = new Settings { BudgetMinutes = 1, PlaylistLength = 10 };
        return (store, ss, cache, pf, new Dictionary<int, string>());
    }

    [Test] public static async Task Hooked_vote_marks_the_spot_and_survives_for_the_other_listener()
    {
        var (store, ss, cache, pf, names) = Rig();
        // Give both listeners the same taste so they count as similar.
        foreach (var id in new[] { "me", "partner" })
            for (int i = 0; i < 4; i++) store.Model(id).ApplyVote(T.Track($"seed{i}", 132, $"132-{i}"), Vote.Love, 800, 4000, Mood.Any);

        var s = ss.Start(new() { "me" }, Mood.Any);
        var batch = await ss.NextAsync(s.Run.Id, 3, names, default);
        var hooked = batch[0].Key;
        ss.Vote(s.Run.Id, hooked, "me", Vote.Hooked, 700, new PlayInfo(12.3, "v2", new() { ["repeat"] = 0.9 }));
        foreach (var b in batch.Skip(1)) ss.Vote(s.Run.Id, b.Key, "me", Vote.NotThis, 700);
        Assert.Equal(12.3, store.HookMarks[hooked].Single().OffsetSec);
        Assert.Equal("v2", s.Run.Votes[0].Play!.Picker);

        await ss.FinishAsync(s.Run.Id, names, default);
        Assert.True(cache.Has(hooked), "kept: partner hasn't heard it");
        Assert.False(cache.Has(batch[1].Key), "ordinary judged clips are still deleted");
        await pf.RunPassAsync(null, default);
        Assert.True(cache.Has(hooked), "background pass doesn't evict it either");

        // Partner's session: the hooked track gets a boost and arrives with the hook position.
        var crowd = ss.Crowd(new[] { "partner" });
        Assert.True(crowd.ContainsKey(hooked) && crowd[hooked].offset == 12.3 && crowd[hooked].boost > 0);
        var s2 = ss.Start(new() { "partner" }, Mood.Any);
        var served = new List<SampleDto>();
        while (served.Count < s2.Planned) { var b = await ss.NextAsync(s2.Run.Id, 5, names, default); if (b.Count == 0) break; served.AddRange(b); }
        var dto = served.FirstOrDefault(x => x.Key == hooked);
        Assert.True(dto != null, "partner gets the hooked track (reserved slot)");
        Assert.True(served.IndexOf(dto!) < 5, "and early");
        Assert.Equal(12.3, dto!.HookOffset);
        Assert.True(served.Where(x => x.Key != hooked).All(x => x.HookOffset == null));

        // Once the partner has heard it, nobody needs the clip.
        ss.Vote(s2.Run.Id, hooked, "partner", Vote.Keep, 900, new PlayInfo(12.3, "crowd"));
        await ss.FinishAsync(s2.Run.Id, names, default);
        Assert.False(cache.Has(hooked));
        Assert.Equal(1, store.Model("partner").Hook.Stats["crowd"].Positives);
    }

    [Test] public static void Own_marks_dont_count_and_dissimilar_listeners_are_ignored()
    {
        var (store, ss, _, _, _) = Rig();
        store.HookMarks["dz:1"] = new() { new HookMark("me", 5, DateTimeOffset.UtcNow) };
        Assert.False(ss.Crowd(new[] { "me" }).ContainsKey("dz:1"), "your own hook isn't social proof");
        Assert.False(ss.Crowd(new[] { "partner" }).ContainsKey("dz:1"), "no shared taste yet = no weight");
    }

    [Test] public static async Task Reserved_slots_respect_vetoes_and_quota()
    {
        var (store, ss, cache, pf, names) = Rig();
        foreach (var id in new[] { "me", "partner" })
            for (int i = 0; i < 4; i++) store.Model(id).ApplyVote(T.Track($"seed{i}", 132, $"132-{i}"), Vote.Love, 800, 4000, Mood.Any);
        await pf.RunPassAsync(null, default);
        var ready = pf.ReadyTracks();
        foreach (var t in ready.Take(10)) store.HookMarks[t.Key] = new() { new HookMark("me", 3, DateTimeOffset.UtcNow) };
        store.Profile("partner").Settings.HatedGenres.Add(ready[0].Genres.First());   // partner vetoes the first one's genre
        var s = ss.Start(new() { "partner" }, Mood.Any);
        var served = new List<SampleDto>();
        while (served.Count < s.Planned) { var b = await ss.NextAsync(s.Run.Id, 4, names, default); if (b.Count == 0) break; served.AddRange(b); }
        int crowdServed = served.Count(x => x.HookOffset != null);
        Assert.Equal(Math.Max(1, s.Planned / 5), crowdServed, $"crowd share of {served.Count}");
        Assert.False(served.Any(x => x.Key == ready[0].Key && x.HookOffset != null && store.Tracks[x.Key].Genres.Contains(ready[0].Genres.First())), "veto wins");
    }

    [Test] public static void Boost_never_revives_a_vetoed_track()
    {
        var m = new PreferenceModel(); m.Rejected.Add("bad");
        var pool = new[] { T.Track("bad", 1, "a"), T.Track("ok", 1, "b") };
        var picks = new Selector(new Random(1)).Pick(pool, 2, new[] { m }, Mood.Any, new Settings(), boost: new Dictionary<string, double> { ["bad"] = 5 });
        Assert.Equal("ok", picks.Single().Key);
    }

    [Test] public static async Task Hooked_tracks_lead_the_playlist()
    {
        var store = new AppStore(Tmp.Dir());
        var m = store.Model("me");
        var run = new RunRecord { Id = "r", ProfileIds = new() { "me" } };
        foreach (var (k, v) in new[] { ("dz:love", Vote.Love), ("dz:hook", Vote.Hooked), ("dz:keep", Vote.Keep) })
        {
            var t = T.Track(k, 132, "132-" + k.Length); store.Tracks[k] = t;
            m.ApplyVote(t, v, 800, 4000, Mood.Any);
            run.Votes.Add(new VoteRecord(k, "me", v, 800, default));
        }
        var list = await new PlaylistBuilder(new DemoCatalog("http://x"), store).BuildAsync(run, new[] { m }, new Settings { PlaylistLength = 5 }, new Dictionary<int, string>(), default);
        Assert.Equal("dz:hook", list[0].Track.Key); Assert.Equal("It hooked you", list[0].Why);
        Assert.Equal("dz:love", list[1].Track.Key);
    }

    [Test] public static void Hook_marks_persist()
    {
        var dir = Tmp.Dir();
        var st = new AppStore(dir);
        st.HookMarks["k"] = new() { new HookMark("me", 7.5, DateTimeOffset.UtcNow) };
        st.Model("me").Hook.Record(new PlayInfo(1, "v2", new() { ["repeat"] = 1 }), Vote.Hooked, 500, 4000);
        st.SaveAll();
        var again = new AppStore(dir);
        Assert.Equal(7.5, again.HookMarks["k"][0].OffsetSec);
        Assert.Equal(1, again.Model("me").Hook.Stats["v2"].Hooked);
    }
}
