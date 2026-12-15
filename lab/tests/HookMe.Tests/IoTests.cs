using System.Net;
using System.Text.Json;
using Microsoft.Extensions.Logging.Abstractions;

namespace HookMe.Tests;

public static class CatalogTests
{
    const string ChartJson = """{"data":[{"id":3135556,"title":"Harder, Better, Faster, Stronger","title_short":"Harder, Better","rank":812345, "preview":"https://cdn.example/p.mp3","artist":{"id":27,"name":"Daft Punk"},"album":{"id":302127,"title":"Discovery"}}],"total":1}""";

    [Test] public static async Task Deezer_chart_parses_tracks()
    {
        var fake = new FakeHttp(_ => FakeHttp.Json(ChartJson));
        var cat = new DeezerCatalog(new HttpClient(fake), TimeSpan.Zero);
        var t = (await cat.GenreChartAsync(113, 10, "US", default)).Single();
        Assert.Equal("dz:3135556", t.Key); Assert.Equal("Harder, Better", t.Title); Assert.Equal("27", t.ArtistId);
        Assert.Equal("Discovery", t.Album); Assert.True(t.Genres.SetEquals(new[] { 113 })); Assert.True(t.Popularity > 0.9);
        await cat.GenreChartAsync(113, 10, "US", default);
        Assert.Equal(1, fake.Requests.Count);   // second call served from the 6-hour chart cache
    }

    [Test] public static async Task Deezer_quota_error_retries_once_then_succeeds()
    {
        int n = 0;
        var fake = new FakeHttp(_ => FakeHttp.Json(n++ == 0 ? """{"error":{"type":"Exception","message":"Quota limit exceeded","code":4}}""" : ChartJson));
        var cat = new DeezerCatalog(new HttpClient(fake), TimeSpan.Zero, TimeSpan.Zero);
        Assert.Equal(1, (await cat.GenreChartAsync(1, 10, "US", default)).Count);
        Assert.Equal(2, fake.Requests.Count);
    }

    [Test] public static async Task Deezer_other_error_throws()
    {
        var cat = new DeezerCatalog(new HttpClient(new FakeHttp(_ => FakeHttp.Json("""{"error":{"code":800,"message":"no data"}}"""))), TimeSpan.Zero);
        await Assert.Throws<HttpRequestException>(() => cat.GenreChartAsync(1, 10, "US", default));
    }

    [Test] public static async Task Deezer_refresh_adds_isrc_and_year()
    {
        var cat = new DeezerCatalog(new HttpClient(new FakeHttp(_ => FakeHttp.Json("""{"id":5,"isrc":"GBDUW0000059","release_date":"2001-03-12","preview":"https://x/new.mp3"}"""))), TimeSpan.Zero);
        var fresh = await cat.RefreshAsync(T.Track("dz:5", 1, "a", year: null), default);
        Assert.Equal("GBDUW0000059", fresh!.Isrc); Assert.Equal(2001, fresh.Year); Assert.Equal("https://x/new.mp3", fresh.PreviewUrl);
        Assert.True(fresh.Genres.Contains(1), "keeps genres");
    }

    [Test] public static void Itunes_match_requires_artist_and_title()
    {
        using var doc = JsonDocument.Parse("""{"results":[ {"artistName":"Someone Else","trackName":"Creep","previewUrl":"https://wrong"}, {"artistName":"Radiohead","trackName":"Creep (Remastered)","previewUrl":"https://right"}]}""");
        Assert.Equal("https://right", ItunesPreviews.BestMatch(doc.RootElement, "Radiohead", "Creep"));
        Assert.Equal(null, ItunesPreviews.BestMatch(doc.RootElement, "Radiohead", "Karma Police"));
        Assert.Equal("beyoncé", ItunesPreviews.Norm("Beyoncé feat. Jay-Z"));
    }
}

public static class StoreTests
{
    [Test] public static void Roundtrip_and_corrupt_file_is_kept()
    {
        var dir = Tmp.Dir();
        var st = new AppStore(dir);
        st.Tracks["k"] = T.Track("k", 4, "a");
        st.Model("me").ApplyVote(st.Tracks["k"], Vote.Love, 500, 4000, Mood.HighBright);
        st.SaveAll();
        var again = new AppStore(dir);
        Assert.True(again.Tracks["k"].Genres.Contains(4));
        Assert.True(again.Model("me").Loved.Contains("k"));
        Assert.True(again.Model("me").Get("HighBright", "g:4")!.A > 1);

        File.WriteAllText(Path.Combine(dir, "runs.json"), "{not json");
        var third = new AppStore(dir);
        Assert.Equal(0, third.Runs.Count);
        Assert.True(Directory.GetFiles(dir, "runs.json.corrupt-*").Length == 1);
    }
}

public static class ClipCacheTests
{
    static ClipEntry E(string k, long bytes, int minutesAgo) => new() { TrackKey = k, FileName = k, Bytes = bytes, LastUsed = DateTimeOffset.UtcNow.AddMinutes(-minutesAgo) };

    [Test] public static void Evicts_unwanted_first_then_oldest()
    {
        var entries = new[] { E("old", 100, 50), E("new", 100, 1), E("bad", 100, 0), E("mid", 100, 10) };
        var v = ClipCache.ChooseEvictions(entries, 200, k => k == "bad");
        Assert.Equal("bad", v[0]); Assert.Equal("old", v[1]); Assert.Equal(2, v.Count);
        Assert.Equal(0, ClipCache.ChooseEvictions(entries, 1000, _ => false).Count);
    }

    [Test] public static void Extension_and_safe_names()
    {
        Assert.Equal(".mp3", ClipCache.ExtensionFor("audio/mpeg", "x"));
        Assert.Equal(".m4a", ClipCache.ExtensionFor(null, "https://a/b.m4a?x"));
        Assert.Equal(".wav", ClipCache.ExtensionFor("audio/wav", "x"));
        Assert.Equal("dz_12_3", ClipCache.SafeName("dz:12/3"));
    }

    [Test] public static async Task Expired_preview_is_refreshed_once()
    {
        var dir = Tmp.Dir(); var store = new AppStore(dir);
        var http = new HttpClient(new FakeHttp(r => r.RequestUri!.AbsolutePath switch
        {
            "/old.mp3" => new HttpResponseMessage(HttpStatusCode.Forbidden),
            "/track/9" => FakeHttp.Json("""{"id":9,"preview":"https://cdn/new.mp3"}"""),
            "/new.mp3" => FakeHttp.Bytes(new byte[1000], "audio/mpeg"),
            _ => new HttpResponseMessage(HttpStatusCode.NotFound),
        }));
        var cache = new ClipCache(store, http, new DeezerCatalog(http, TimeSpan.Zero), null);
        var t = T.Track("dz:9", 1, "a") with { PreviewUrl = "https://cdn/old.mp3" };
        Assert.True(await cache.EnsureAsync(t, "US", default));
        Assert.True(File.Exists(cache.PathFor("dz:9")!));
        Assert.Equal(1000L, store.Clips["dz:9"].Bytes);
        cache.Remove("dz:9");
        Assert.False(cache.Has("dz:9"));
        Assert.Equal(0, Directory.GetFiles(store.ClipDir).Length);
    }

    [Test] public static async Task Oversized_or_missing_preview_is_rejected()
    {
        var store = new AppStore(Tmp.Dir());
        var http = new HttpClient(new FakeHttp(r => r.RequestUri!.AbsolutePath == "/big.mp3"
            ? FakeHttp.Bytes(new byte[4_000_000], "audio/mpeg") : FakeHttp.Json("""{"id":1}""")));
        var cache = new ClipCache(store, http, new DeezerCatalog(http, TimeSpan.Zero), null);
        Assert.False(await cache.EnsureAsync(T.Track("dz:1", 1, "a") with { PreviewUrl = "https://c/big.mp3" }, "US", default));
        Assert.False(await cache.EnsureAsync(T.Track("dz:2", 1, "a") with { PreviewUrl = null }, "US", default));
        Assert.Equal(0, store.Clips.Count);
    }
}

public static class DiscoveryTests
{
    [Test] public static void Genre_weight_follows_adventure()
    {
        var m = new PreferenceModel();
        for (int i = 0; i < 3; i++) m.ApplyVote(T.Track("x" + i, 1, "a" + i), Vote.Love, 800, 4000, Mood.Any);
        var ms = new[] { m };
        Assert.Equal(0.0, Discovery.GenreWeight(5, ms, new Settings { HatedGenres = { 5 } }));
        Assert.True(Discovery.GenreWeight(1, ms, new Settings { Adventure = 0 }) > 3 * Discovery.GenreWeight(2, ms, new Settings { Adventure = 0 }));
        Assert.Near(1.0, Discovery.GenreWeight(2, ms, new Settings { Adventure = 1 }), 1e-9);
        Assert.Equal(1.0, Discovery.GenreWeight(9, ms, new Settings { Adventure = 0, LovedGenres = { 9 } }));
    }

    [Test] public static void PickGenres_count_follows_range_and_skips_hated()
    {
        var gs = Enumerable.Range(1, 12).Select(i => new Genre(i, "g" + i)).ToList();
        var ms = new[] { new PreferenceModel() };
        Assert.Equal(2, Discovery.PickGenres(gs, ms, new Settings { Range = 0 }, new Random(1)).Count);
        var wide = Discovery.PickGenres(gs, ms, new Settings { Range = 1, HatedGenres = { 3, 4 } }, new Random(1));
        Assert.Equal(8, wide.Count); Assert.False(wide.Contains(3) || wide.Contains(4)); Assert.Equal(8, wide.Distinct().Count());
    }

    [Test] public static async Task Expand_adds_unseen_tracks_and_merges_genres()
    {
        var store = new AppStore(Tmp.Dir());
        var m = store.Model("me");
        var d = new Discovery(new DemoCatalog("http://local"), store, new Random(2));
        int added = await d.ExpandAsync(new[] { m }, new Settings { Range = 0.5 }, default);
        Assert.True(added > 0 && store.Tracks.Count == added);

        var seen = store.Tracks.Values.First();
        m.Seen.Add("demo:new");
        Assert.Equal(0, d.Merge(new[] { seen with { Genres = new HashSet<int> { 999 } }, T.Track("demo:new", 1, "a") }, new[] { m }));
        Assert.True(store.Tracks[seen.Key].Genres.Contains(999));
    }

    [Test] public static void Popularity_fit_orders_artists()
    {
        var a = new[] { new ArtistRef("big", "Big", 10_000_000), new ArtistRef("small", "Small", 300) };
        Assert.Equal("small", Discovery.OrderByPopularityFit(a, new Settings { Popularity = 0.1 }).First().Id);
        Assert.Equal("big", Discovery.OrderByPopularityFit(a, new Settings { Popularity = 1 }).First().Id);
    }
}

public static class YouTubeTests
{
    [Test] public static void Official_sources_win()
    {
        double topic = YouTubeService.ScoreOfficial("Creep", "Radiohead - Topic", "Radiohead", "Creep");
        double vevo = YouTubeService.ScoreOfficial("Radiohead - Creep (Official Video)", "RadioheadVEVO", "Radiohead", "Creep");
        double fan = YouTubeService.ScoreOfficial("Creep", "musiclover99", "Radiohead", "Creep");
        double cover = YouTubeService.ScoreOfficial("Creep (cover)", "Radiohead - Topic", "Radiohead", "Creep");
        double wrong = YouTubeService.ScoreOfficial("Karma Police", "Radiohead - Topic", "Radiohead", "Creep");
        Assert.True(topic > fan && vevo > fan && topic > cover && topic > wrong);
        Assert.True(YouTubeService.ScoreOfficial("Staying Alive", "Bee Gees - Topic", "Bee Gees", "Staying Alive")
                    == YouTubeService.ScoreOfficial("Staying Alive", "Bee Gees - Topic", "Bee Gees", "Staying Alive"), "deterministic");
        Assert.True(YouTubeService.ScoreOfficial("Staying Alive", "Bee Gees - Topic", "Bee Gees", "Staying Alive") >= 6, "'alive' is not 'live'");
        Assert.True(YouTubeService.ScoreOfficial("Song (Live at Wembley)", "Band - Topic", "Band", "Song") < YouTubeService.ScoreOfficial("Song", "Band - Topic", "Band", "Song"));
    }

    [Test] public static void PickOfficial_refuses_weak_matches()
    {
        using var doc = JsonDocument.Parse("""{"items":[ {"id":{"videoId":"fan"},"snippet":{"title":"Creep cover","channelTitle":"guy"}}, {"id":{"videoId":"good"},"snippet":{"title":"Creep","channelTitle":"Radiohead - Topic"}}]}""");
        Assert.Equal("good", YouTubeService.PickOfficial(doc.RootElement, "Radiohead", "Creep"));
        using var bad = JsonDocument.Parse("""{"items":[{"id":{"videoId":"fan"},"snippet":{"title":"Creep karaoke","channelTitle":"guy"}}]}""");
        Assert.Equal(null, YouTubeService.PickOfficial(bad.RootElement, "Radiohead", "Creep"));
    }

    [Test] public static void Client_file_and_quota_estimate()
    {
        var store = new AppStore(Tmp.Dir());
        var yt = new YouTubeService(store, new HttpClient());
        Assert.False(yt.HasClient);
        File.WriteAllText(yt.ClientPath, """{"installed":{"client_id":"abc.apps.googleusercontent.com","client_secret":"s3"}}""");
        Assert.Equal(("abc.apps.googleusercontent.com", "s3"), yt.LoadClient()!.Value);
        var items = new[] { new PlaylistItem(T.Track("a", 1, "x"), 1, ""), new PlaylistItem(T.Track("b", 1, "y"), 1, "") };
        Assert.Equal(50 + 2 * 150, yt.EstimateCost(items));
        store.YouTubeMatches["a"] = "vid";
        Assert.Equal(50 + 150 + 50, yt.EstimateCost(items));
        Assert.Equal(YouTubeService.DailyQuota, yt.QuotaLeft());
        var url = yt.BeginAuth("http://127.0.0.1:5178/auth/youtube/callback");
        Assert.True(url.Contains("code_challenge_method=S256") && url.Contains("access_type=offline"));
    }

    [Test] public static async Task Auth_rejects_wrong_state()
    {
        var store = new AppStore(Tmp.Dir());
        var yt = new YouTubeService(store, new HttpClient(new FakeHttp(_ => FakeHttp.Json("{}"))));
        File.WriteAllText(yt.ClientPath, """{"installed":{"client_id":"c","client_secret":"s"}}""");
        yt.BeginAuth("http://127.0.0.1/cb");
        await Assert.Throws<InvalidOperationException>(() => yt.CompleteAuthAsync("code", "forged", default));
    }

    [Test] public static void Secret_roundtrip()
    {
        var p = Path.Combine(Tmp.Dir(), "s.bin");
        SecretStore.Write(p, "refresh-123");
        Assert.Equal("refresh-123", SecretStore.Read(p));
        Assert.Equal(null, SecretStore.Read(p + "missing"));
    }
}

public static class ExportTests
{
    [Test] public static void Amazon_csv_escapes_and_blocks_formulas()
    {
        var t = T.Track("k", 1, "a") with { Title = "Hello, \"World\"", Album = "=HYPERLINK(1)", Isrc = "USABC" };
        var csv = Exports.AmazonCsv(new[] { new PlaylistItem(t, 1, "") });
        var lines = csv.Split("\r\n");
        Assert.Equal("Title,Artist,Album,ISRC", lines[0]);
        Assert.Equal("\"Hello, \"\"World\"\"\",Artist a,'=HYPERLINK(1),USABC", lines[1]);
    }
}

public static class PlaylistTests
{
    static (AppStore store, PreferenceModel m, RunRecord run) Setup(params (string key, int genre, string artist, Vote v)[] votes)
    {
        var store = new AppStore(Tmp.Dir());
        var m = store.Model("me");
        var run = new RunRecord { Id = "r1", ProfileIds = new() { "me" }, StartedAt = DateTimeOffset.UtcNow };
        foreach (var (k, g, a, v) in votes)
        {
            var t = T.Track(k, g, a); store.Tracks[k] = t;
            m.ApplyVote(t, v, 900, 4000, Mood.Any);
            run.Votes.Add(new VoteRecord(k, "me", v, 900, DateTimeOffset.UtcNow));
        }
        return (store, m, run);
    }

    [Test] public static async Task Liked_first_loved_before_kept_rejected_excluded()
    {
        var (store, m, run) = Setup(("dz:k1", 132, "132-1", Vote.Keep), ("dz:l1", 132, "132-2", Vote.Love), ("dz:n1", 152, "152-1", Vote.NotThis));
        var b = new PlaylistBuilder(new DemoCatalog("http://local"), store);
        var list = await b.BuildAsync(run, new[] { m }, new Settings { PlaylistLength = 12 }, new Dictionary<int, string> { [132] = "Pop" }, default);
        Assert.Equal("dz:l1", list[0].Track.Key); Assert.Equal("dz:k1", list[1].Track.Key);
        Assert.Equal(12, list.Count);
        Assert.False(list.Any(i => i.Track.Key == "dz:n1"));
        Assert.True(list.All(i => i.Why.Length > 0));
        Assert.Equal(list.Count, list.Select(i => i.Track.Key).Distinct().Count());
        Assert.True(list.GroupBy(i => i.Track.ArtistId).Max(g => g.Count()) <= 3, "artist variety");
    }

    [Test] public static async Task Duo_only_keeps_tracks_both_liked()
    {
        var store = new AppStore(Tmp.Dir());
        var a = store.Model("a"); var b2 = store.Model("b");
        var run = new RunRecord { Id = "r2", ProfileIds = new() { "a", "b" } };
        foreach (var (k, va, vb) in new[] { ("dz:both", Vote.Keep, Vote.Love), ("dz:one", Vote.Love, Vote.NotThis) })
        {
            var t = T.Track(k, 132, "132-" + k.Length); store.Tracks[k] = t;
            a.ApplyVote(t, va, 900, 4000, Mood.Any); b2.ApplyVote(t, vb, 900, 4000, Mood.Any);
            run.Votes.Add(new VoteRecord(k, "a", va, 900, default)); run.Votes.Add(new VoteRecord(k, "b", vb, 900, default));
        }
        var list = await new PlaylistBuilder(new DemoCatalog("http://local"), store).BuildAsync(run, new[] { a, b2 }, new Settings { PlaylistLength = 5 }, new Dictionary<int, string>(), default);
        Assert.Equal("dz:both", list[0].Track.Key);
        Assert.Equal("Loved by one of you, kept by the other", list[0].Why);
        Assert.False(list.Any(i => i.Track.Key == "dz:one"));
    }

    [Test] public static void Playoff_pairs_close_scores_from_different_artists()
    {
        var m = new PreferenceModel();
        var liked = Enumerable.Range(0, 12).Select(i => T.Track("t" + i, 1, "a" + (i % 6))).ToList();
        foreach (var t in liked) m.ApplyVote(t, Vote.Keep, 900, 4000, Mood.Any);
        var pairs = PlaylistBuilder.PlayoffPairs(liked, new[] { m }, Mood.Any, new Settings());
        Assert.True(pairs.Count is > 0 and <= 5);
        Assert.True(pairs.All(p => p.a.ArtistId != p.b.ArtistId));
        Assert.Equal(0, PlaylistBuilder.PlayoffPairs(liked.Take(1), new[] { m }, Mood.Any, new Settings()).Count);
    }
}

public static class SessionTests
{
    /// <summary>End-to-end over the demo catalog: start → adaptive batches → votes → playoff → playlist; clips cleaned up.</summary>
    [Test] public static async Task Full_session_flow()
    {
        var store = new AppStore(Tmp.Dir());
        var cat = new DemoCatalog("http://demo");
        var http = new HttpClient(new FakeHttp(r => FakeHttp.Bytes(DemoCatalog.Wav(r.RequestUri!.Segments[^1]), "audio/wav")));
        var cache = new ClipCache(store, http, cat, null);
        var disc = new Discovery(cat, store, new Random(5));
        var pf = new Prefetcher(store, disc, cache, NullLogger<Prefetcher>.Instance);
        var ss = new SessionService(store, pf, cache, disc, new PlaylistBuilder(cat, store));
        store.Profile("me").Settings = new Settings { BudgetMinutes = 1, SampleSeconds = 4, PlaylistLength = 15, HatedGenres = { 98 } };
        var names = (await disc.GenresAsync(default)).ToDictionary(g => g.Id, g => g.Name);

        var s = ss.Start(new() { "me" }, Mood.HighBright);
        Assert.Equal(13, s.Planned);
        var served = new List<SampleDto>();
        while (served.Count < s.Planned)
        {
            var batch = await ss.NextAsync(s.Run.Id, 3, names, default);
            if (batch.Count == 0) break;
            served.AddRange(batch);
            foreach (var item in batch)
            {
                Assert.True(cache.Has(item.Key), "clip is on disk before it's served");
                Assert.False(item.Genres.Contains("Classical"), "hated genre never served");
                var v = item.Genres.Contains("Metal") ? Vote.KillGenre : item.Genres.Contains("Pop") ? Vote.Love : Vote.Keep;
                ss.Vote(s.Run.Id, item.Key, "me", v, 1200);
            }
        }
        Assert.Equal(s.Planned, served.Count);
        Assert.Equal(served.Count, served.Select(x => x.Key).Distinct().Count());

        var pairs = ss.Playoff(s.Run.Id);
        if (pairs.Count > 0) ss.Duel(s.Run.Id, pairs[0].a.Key, pairs[0].b.Key);
        await Assert.Throws<ArgumentException>(() => { ss.Duel(s.Run.Id, "x", "y"); return Task.CompletedTask; });

        var run = await ss.FinishAsync(s.Run.Id, names, default);
        Assert.Equal(15, run.Playlist.Count);
        Assert.False(run.Playlist.Any(p => p.Track.Genres.Contains(98)));
        Assert.True(served.All(x => !cache.Has(x.Key)), "judged clips are deleted");
        Assert.True(store.Model("me").Seen.IsSupersetOf(served.Select(x => x.Key)));
        Assert.Equal(1, new AppStore(store.DataDir).Runs.Count);
        await Assert.Throws<KeyNotFoundException>(() => ss.NextAsync(s.Run.Id, 1, names, default));

        // Next session never repeats a judged sample.
        var s2 = ss.Start(new() { "me" }, Mood.Any);
        var next = await ss.NextAsync(s2.Run.Id, 5, names, default);
        Assert.False(next.Any(n => served.Any(x => x.Key == n.Key)));
    }

    [Test] public static async Task Prefetch_overstocks_and_evicts_unwanted()
    {
        var store = new AppStore(Tmp.Dir());
        var cat = new DemoCatalog("http://demo");
        var http = new HttpClient(new FakeHttp(r => FakeHttp.Bytes(DemoCatalog.Wav(r.RequestUri!.Segments[^1]), "audio/wav")));
        var cache = new ClipCache(store, http, cat, null);
        var pf = new Prefetcher(store, new Discovery(cat, store, new Random(1)), cache, NullLogger<Prefetcher>.Instance);
        await pf.RunPassAsync(null, default);
        Assert.True(pf.ReadyTracks().Count >= pf.Target(), $"ready {pf.ReadyTracks().Count} target {pf.Target()}");
        Assert.Equal((int)Math.Ceiling(Selector.SessionSize(new Settings(), 1500) * Prefetcher.Overstock), pf.Target());

        // Hating a genre purges its clips on the next pass.
        var victim = pf.ReadyTracks().First().Genres.First();
        store.Profile("me").Settings.HatedGenres.Add(victim);
        await pf.RunPassAsync(null, default);
        Assert.False(store.Clips.Keys.Any(k => store.Tracks[k].Genres.Contains(victim)));
    }
    [Test] public static async Task Open_session_clips_survive_eviction_and_lost_clips_are_replaced()
    {
        var store = new AppStore(Tmp.Dir());
        var cat = new DemoCatalog("http://demo");
        var http = new HttpClient(new FakeHttp(r => FakeHttp.Bytes(DemoCatalog.Wav(r.RequestUri!.Segments[^1]), "audio/wav")));
        var cache = new ClipCache(store, http, cat, null);
        var disc = new Discovery(cat, store, new Random(4));
        var pf = new Prefetcher(store, disc, cache, NullLogger<Prefetcher>.Instance);
        var ss = new SessionService(store, pf, cache, disc, new PlaylistBuilder(cat, store));
        store.Profile("me").Settings = new Settings { BudgetMinutes = 1 };
        var names = new Dictionary<int, string>();
        var s = ss.Start(new() { "me" }, Mood.Any);
        var batch = await ss.NextAsync(s.Run.Id, 4, names, default);
        ss.Vote(s.Run.Id, batch[0].Key, "me", Vote.Love, 800);           // now Seen = "unwanted" for the cache
        await pf.RunPassAsync(null, default);
        Assert.True(cache.Has(batch[0].Key), "voted clip stays for the playoff while the session is open");

        ss.MarkLost(s.Run.Id, batch[1].Key);
        Assert.False(cache.Has(batch[1].Key));
        int total = batch.Count - 1;
        while (true) { var b = await ss.NextAsync(s.Run.Id, 5, names, default); if (b.Count == 0) break; Assert.False(b.Any(x => x.Key == batch[1].Key)); total += b.Count; }
        Assert.Equal(s.Planned, total);
    }
}
