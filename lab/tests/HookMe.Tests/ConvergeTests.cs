using Microsoft.Extensions.Logging.Abstractions;

namespace HookMe.Tests;

public static class ConvergenceMathTests
{
    static RunRecord Run(params (string key, string who, Vote v)[] votes)
    {
        var r = new RunRecord { Id = "r", ProfileIds = new() { "a", "b" } };
        foreach (var (k, w, v) in votes) r.Votes.Add(new VoteRecord(k, w, v, 900, default));
        return r;
    }

    [Test] public static void Counts_agreement_both_liked_and_ignores_skips()
    {
        var run = Run(
            ("t1", "a", Vote.Love), ("t1", "b", Vote.Hooked),       // both liked
            ("t2", "a", Vote.NotThis), ("t2", "b", Vote.KillGenre), // both passed: agreement
            ("t3", "a", Vote.Keep), ("t3", "b", Vote.NotThis),      // disagree
            ("t4", "a", Vote.Love), ("t4", "b", Vote.Skip),         // no opinion from b
            ("t5", "a", Vote.Love));                                  // b never voted
        var m = Convergence.Compute(run, "a", "b", similarity: 0.5, previous: 40);
        Assert.Equal(4, m.Samples); Assert.Equal(2, m.Agree); Assert.Equal(1, m.Disagree); Assert.Equal(1, m.BothLiked);
        Assert.Near(0.667, m.Agreement, 0.001);
        Assert.Equal((int)Math.Round(100 * (0.6 * 2 / 3.0 + 0.4 * 0.5)), m.Compatibility);
        Assert.Equal(40, m.Previous);
    }

    [Test] public static void No_shared_reactions_is_neutral_and_key_is_order_free()
    {
        var m = Convergence.Compute(Run(("t1", "a", Vote.Love)), "a", "b", 0, null);
        Assert.Equal(0.5, m.Agreement); Assert.Equal(30, m.Compatibility);
        Assert.Equal(Convergence.PairKey("x", "y"), Convergence.PairKey("y", "x"));
    }
}

public static class JoinTests
{
    static (AppStore store, SessionService ss, Dictionary<int, string> names) Rig()
    {
        var store = new AppStore(Tmp.Dir());
        var cat = new DemoCatalog("http://demo");
        var http = new HttpClient(new FakeHttp(r => FakeHttp.Bytes(DemoCatalog.Wav(r.RequestUri!.Segments[^1]), "audio/wav")));
        var cache = new ClipCache(store, http, cat, null);
        var disc = new Discovery(cat, store, new Random(9));
        var pf = new Prefetcher(store, disc, cache, NullLogger<Prefetcher>.Instance);
        var ss = new SessionService(store, pf, cache, disc, new PlaylistBuilder(cat, store));
        store.Profiles.Add(new Profile { Id = "sam", Name = "Sam" });
        store.Profiles.Add(new Profile { Id = "kim", Name = "Kim" });
        foreach (var p in store.Profiles) p.Settings = new Settings { BudgetMinutes = 1, PlaylistLength = 8 };
        return (store, ss, new Dictionary<int, string>());
    }

    [Test] public static void Join_rules()
    {
        var (_, ss, _) = Rig();
        var solo = ss.Start(new() { "me" }, Mood.Any);
        Assert.Equal(null, solo.JoinCode);
        var s = ss.Start(new() { "me" }, Mood.Any, converge: true);
        Assert.True(s.JoinCode is { Length: 4 });
        Assert.Equal("waiting", ss.Now(s.Run.Id).Phase);

        Assert.Equal(null, Throws(() => ss.Join("0000" == s.JoinCode ? "0001" : "0000", "sam")) is KeyNotFoundException ? null : "x");
        Assert.True(Throws(() => ss.Join(s.JoinCode!, "me")) is ArgumentException, "host can't join as partner");
        ss.Join(s.JoinCode!, "sam");
        ss.Join(s.JoinCode!, "sam");   // rejoin after reload is fine
        Assert.Equal(2, s.ProfileIds.Count);
        Assert.Equal("me,sam", string.Join(",", s.Run.ProfileIds), "run lists each listener once");
        Assert.True(Throws(() => ss.Join(s.JoinCode!, "kim")) is InvalidOperationException, "only two");
        Assert.True(Throws(() => ss.Start(new() { "me", "sam" }, Mood.Any, converge: true)) is ArgumentException);
        Assert.True(Throws(() => ss.Start(new() { "me", "me" }, Mood.Any)) is ArgumentException);
    }

    static Exception? Throws(Action a) { try { a(); return null; } catch (Exception e) { return e; } }

    [Test] public static async Task Partner_follows_host_votes_live_and_gets_the_result()
    {
        var (store, ss, names) = Rig();
        var s = ss.Start(new() { "me" }, Mood.Any, converge: true);
        ss.Join(s.JoinCode!, "sam");
        Assert.Equal("ready", ss.Now(s.Run.Id).Phase);
        var served = new List<SampleDto>();
        while (served.Count < s.Planned) { var b = await ss.NextAsync(s.Run.Id, 3, names, default); if (b.Count == 0) break; served.AddRange(b); }

        for (int i = 0; i < served.Count; i++)
        {
            var key = served[i].Key;
            ss.SetNow(s.Run.Id, key, 8.5);
            var now = ss.Now(s.Run.Id);
            Assert.Equal("playing", now.Phase); Assert.Equal(key, now.Key); Assert.Equal(i + 1, now.Index);
            ss.Vote(s.Run.Id, key, "me", i % 3 == 0 ? Vote.NotThis : Vote.Love, 900, new PlayInfo(8.5, "v2"));
            ss.Vote(s.Run.Id, key, "sam", i == 1 ? Vote.Hooked : i % 3 == 0 ? Vote.NotThis : Vote.Keep, 1100);   // partner sends no offset
            now = ss.Now(s.Run.Id);
            Assert.Equal(2, now.Votes.Count);
            Assert.True(now.Match!.Samples == i + 1);
        }
        Assert.Equal(8.5, store.HookMarks[served[1].Key].Single(m => m.ProfileId == "sam").OffsetSec, "partner's hook uses the host's position");
        var live = ss.Now(s.Run.Id).Match!;
        Assert.Equal(live.Samples, live.Agree, "these two agreed on everything");
        Assert.Equal("Me,Sam", string.Join(",", ss.Now(s.Run.Id).Players.Select(p => p.Name)));

        var run = await ss.FinishAsync(s.Run.Id, names, default);
        var done = ss.Now(s.Run.Id);
        Assert.Equal("done", done.Phase); Assert.Equal(run.Id, done.RunId);
        var hist = store.Pairs[Convergence.PairKey("me", "sam")];
        Assert.Equal(run.Id, hist.Single().RunId);
        Assert.Equal(live.Compatibility, hist[0].Compatibility);
        Assert.True(run.Playlist.Count > 0);

        // Second session: the match remembers the previous one.
        var s2 = ss.Start(new() { "sam" }, Mood.Any, converge: true);
        ss.Join(s2.JoinCode!, "me");
        Assert.Equal(hist[0].Compatibility, ss.Now(s2.Run.Id).Match!.Previous);
    }

    [Test] public static async Task Bridge_artists_are_related_to_both_tastes()
    {
        var store = new AppStore(Tmp.Dir());
        var a = new PreferenceModel(); var b = new PreferenceModel();
        // Demo catalog: artist "g-n" is related to "g-(n+1..n+5)". 132-1 and 132-3 share 132-4, 132-5, 132-6.
        for (int i = 0; i < 3; i++)
        {
            a.ApplyVote(T.Track($"a{i}", 132, "132-1") with { Artist = "Pop Act B" }, Vote.Love, 800, 4000, Mood.Any);
            b.ApplyVote(T.Track($"b{i}", 132, "132-3") with { Artist = "Pop Act D" }, Vote.Love, 800, 4000, Mood.Any);
        }
        var d = new Discovery(new DemoCatalog("http://x"), store, new Random(1));
        var bridge = await d.BridgeAsync(a, b, default);
        var artists = bridge.Select(t => t.Artist).Distinct().ToHashSet();
        Assert.True(bridge.Count > 0 && bridge.All(t => t.Source.StartsWith("bridge:")));
        Assert.True(artists.SetEquals(new[] { "Pop Act D", "Pop Act E", "Pop Act F", "Pop Act G" }), string.Join(",", artists));
    }
}
