using System.Net;
using System.Text.Json;

namespace HookMe.Tests;

public static class LangTests
{
    [Test] public static void Detects_common_cases()
    {
        Assert.Equal("es", Lang.Detect("Corazón Partío"));
        Assert.Equal("es", Lang.Detect("Tití Me Preguntó", "Un Verano Sin Ti"));
        Assert.Equal("pt", Lang.Detect("Não Sei"));
        Assert.Equal("en", Lang.Detect("Shape of You"));
        Assert.Equal("en", Lang.Detect("Feel It Still"));
        Assert.Equal("de", Lang.Detect("Ich will"));
        Assert.Equal("ko", Lang.Detect("강남스타일"));
        Assert.Equal("ja", Lang.Detect("夜に駆ける"));
        Assert.Equal("ru", Lang.Detect("Кукла колдуна"));
    }

    [Test] public static void Stays_silent_when_unsure()
    {
        Assert.Equal(Lang.Unknown, Lang.Detect("Despacito"));
        Assert.Equal(Lang.Unknown, Lang.Detect(""));
        Assert.Equal(Lang.Unknown, Lang.Detect("Blinding Lights (feat. Bad Bunny)"), "featured credit must not count");
        Assert.Equal(Lang.Unknown, Lang.Detect("Me Porto Bonito"), "es/pt tie stays unknown");
    }

    [Test] public static void Allowed_follows_settings()
    {
        var es = T.Track("x", 1, "a") with { Title = "Corazón Partío" };
        var unknown = T.Track("y", 1, "a") with { Title = "Despacito" };
        Assert.True(Lang.Allowed(es, new Settings()), "no languages picked = all allowed");
        var enOnly = new Settings { Languages = { "en" } };
        Assert.False(Lang.Allowed(es, enOnly));
        Assert.True(Lang.Allowed(unknown, enOnly));
        enOnly.AllowUnknownLanguage = false;
        Assert.False(Lang.Allowed(unknown, enOnly));
    }

    [Test] public static void Filter_reaches_scoring_and_cache()
    {
        var es = T.Track("x", 1, "a") with { Title = "Corazón Partío" };
        var s = new Settings { Languages = { "en" } };
        Assert.Equal(0.0, new Selector(new Random(1)).Score(es, new[] { new PreferenceModel() }, Mood.Any, s, false));
        Assert.False(Prefetcher.Wanted(es, new[] { new PreferenceModel() }, s));
    }

    [Test] public static void Language_is_learned_from_votes()
    {
        var m = new PreferenceModel();
        m.ApplyVote(T.Track("x", 1, "a") with { Title = "Corazón Partío" }, Vote.NotThis, 800, 4000, Mood.Any);
        Assert.True(m.Get("*", "l:es")!.Mean < 0.5);
        m.ApplyVote(T.Track("y", 1, "b") with { Title = "Shape of You" }, Vote.Keep, 800, 4000, Mood.Any);
        Assert.True(m.Get("*", "l:en")!.Mean > 0.5);
    }
}

public static class ArtistKeyTests
{
    [Test] public static void Same_artist_from_two_sources_is_one_identity()
    {
        var dz = T.Track("dz:1", 1, "27") with { Artist = "Daft Punk" };
        var ap = T.Track("it:9", 1, "am:5468295") with { Artist = "Daft Punk" };
        Assert.Equal(dz.ArtistKey, ap.ArtistKey);
        var picks = new Selector(new Random(1)).Pick(new[] { dz, ap, T.Track("dz:2", 1, "x") with { Artist = "Justice" } }, 2,
            new[] { new PreferenceModel() }, Mood.Any, new Settings(), sampled: false);
        Assert.Equal(2, picks.Select(p => p.ArtistKey).Distinct().Count());
    }

    [Test] public static void Old_models_migrate_to_name_keys_once()
    {
        var m = new PreferenceModel();
        m.ArtistNames["27"] = "Daft Punk";
        m.Get("*", "a:27", true)!.A = 4;
        m.Get("HighBright", "a:27", true)!.B = 3;
        m.MigrateArtistKeys();
        Assert.True(m.ArtistKeysV2);
        Assert.Equal(null, m.Get("*", "a:27"));
        Assert.Equal(4.0, m.Get("*", "a:daftpunk")!.A);
        Assert.Equal(3.0, m.Get("HighBright", "a:daftpunk")!.B);
        Assert.Equal("27", m.ArtistIds["daftpunk"]);
        Assert.Equal("Daft Punk", m.ArtistNames["daftpunk"]);
        m.MigrateArtistKeys();
        Assert.Equal(4.0, m.Get("*", "a:daftpunk")!.A, "idempotent");
    }

    [Test] public static void Store_migrates_on_load_and_new_models_skip_it()
    {
        var dir = Tmp.Dir();
        File.WriteAllText(Path.Combine(dir, "model-me.json"), """{"contexts":{"*":{"a:27":{"a":3,"b":1}}},"artistNames":{"27":"Daft Punk"}}""");
        var st = new AppStore(dir);
        Assert.Equal(3.0, st.Model("me").Get("*", "a:daftpunk")!.A);
        Assert.True(st.Model("fresh").ArtistKeysV2);
    }

    [Test] public static void Deezer_id_preferred_over_apple_id()
    {
        var m = new PreferenceModel();
        m.ApplyVote(T.Track("it:1", 1, "am:55") with { Artist = "Muse" }, Vote.Keep, 800, 4000, Mood.Any);
        Assert.Equal("am:55", m.ArtistIds["muse"]);
        m.ApplyVote(T.Track("dz:2", 1, "705") with { Artist = "Muse" }, Vote.Keep, 800, 4000, Mood.Any);
        Assert.Equal("705", m.ArtistIds["muse"]);
        m.ApplyVote(T.Track("it:3", 1, "am:55") with { Artist = "Muse" }, Vote.Keep, 800, 4000, Mood.Any);
        Assert.Equal("705", m.ArtistIds["muse"]);
    }
}

public static class AppleChartTests
{
    const string Feed = """{"feed":{"entry":[{"im:name":{"label":"Espresso"},"im:collection":{"im:name":{"label":"Espresso - Single"}},"link":[{"attributes":{"rel":"alternate","type":"text/html","href":"https://music.apple.com/us/album/x?i=1"}},{"im:duration":{"label":"30000"},"attributes":{"title":"Preview","rel":"enclosure","type":"audio/x-m4a","href":"https://audio-ssl.itunes.apple.com/p1.m4a","im:assetType":"preview"}}],"id":{"label":"https://music.apple.com/us/album/x?i=1","attributes":{"im:id":"1739659144"}},"im:artist":{"label":"Sabrina Carpenter","attributes":{"href":"https://music.apple.com/us/artist/sabrina-carpenter/390647681?uo=2"}},"im:releaseDate":{"label":"2024-04-11T00:00:00-07:00"}},{"im:name":{"label":"Second"},"link":{"attributes":{"rel":"enclosure","href":"https://p2.m4a"}},"id":{"attributes":{"im:id":"2"}},"im:artist":{"label":"Band Two"}}]}}""";

    [Test] public static void Parses_feed_entries()
    {
        using var doc = JsonDocument.Parse(Feed);
        var list = AppleCharts.Parse(doc.RootElement, 132);
        Assert.Equal(2, list.Count);
        var t = list[0];
        Assert.Equal("it:1739659144", t.Key); Assert.Equal("Espresso", t.Title); Assert.Equal("Sabrina Carpenter", t.Artist);
        Assert.Equal("am:390647681", t.ArtistId); Assert.Equal("https://audio-ssl.itunes.apple.com/p1.m4a", t.PreviewUrl);
        Assert.Equal(2024, t.Year); Assert.True(t.Genres.Contains(132)); Assert.True(t.Popularity > list[1].Popularity || list[1].Popularity > 0.9);
        Assert.Equal("https://p2.m4a", list[1].PreviewUrl);
        Assert.Equal("am:bandtwo", list[1].ArtistId, "artist without link falls back to a name id");
    }

    [Test] public static void Single_entry_and_empty_feeds()
    {
        using var one = JsonDocument.Parse("""{"feed":{"entry":{"im:name":{"label":"Only"},"id":{"attributes":{"im:id":"7"}},"im:artist":{"label":"Solo"}}}}""");
        Assert.Equal(1, AppleCharts.Parse(one.RootElement, 1).Count);
        using var none = JsonDocument.Parse("""{"feed":{"author":{}}}""");
        Assert.Equal(0, AppleCharts.Parse(none.RootElement, 1).Count);
    }
}

public static class RegionalCatalogTests
{
    const string DeezerChart = """{"data":[{"id":5,"title":"Pegao","rank":500000,"preview":"https://dz/p.mp3","artist":{"id":9,"name":"Camilo"},"album":{"title":"X"}}]}""";
    const string AppleFeed = """{"feed":{"entry":[{"im:name":{"label":"Espresso"},"id":{"attributes":{"im:id":"11"}},"im:artist":{"label":"Sabrina Carpenter","attributes":{"href":"https://music.apple.com/us/artist/s/390647681"}},"link":{"attributes":{"rel":"enclosure","href":"https://a/p.m4a"}}}]}}""";

    static (RegionalCatalog cat, FakeHttp http) Make(Func<HttpRequestMessage, HttpResponseMessage> respond)
    {
        var fake = new FakeHttp(respond);
        var client = new HttpClient(fake);
        return (new RegionalCatalog(new DeezerCatalog(client, TimeSpan.Zero), new AppleCharts(client)), fake);
    }

    [Test] public static async Task Mapped_genre_uses_region_chart()
    {
        var (cat, http) = Make(r => r.RequestUri!.Host == "itunes.apple.com" ? FakeHttp.Json(AppleFeed) : FakeHttp.Json(DeezerChart));
        var list = await cat.GenreChartAsync(132, 50, "US", default);
        Assert.Equal("it:11", list.Single().Key);
        Assert.True(http.Requests.Single().Contains("itunes.apple.com/us/rss/topsongs/limit=50/genre=14/json"));
        Assert.Equal(null, cat.LastWarning);
    }

    [Test] public static async Task Apple_failure_or_unmapped_genre_falls_back_to_deezer()
    {
        var (cat, _) = Make(r => r.RequestUri!.Host == "itunes.apple.com" ? new HttpResponseMessage(HttpStatusCode.ServiceUnavailable) : FakeHttp.Json(DeezerChart));
        Assert.Equal("dz:5", (await cat.GenreChartAsync(132, 50, "US", default)).Single().Key);
        Assert.True(cat.LastWarning!.Contains("used Deezer"));
        var (cat2, http2) = Make(_ => FakeHttp.Json(DeezerChart));
        Assert.Equal("dz:5", (await cat2.GenreChartAsync(999, 50, "US", default)).Single().Key);
        Assert.False(http2.Requests.Any(r => r.Contains("itunes")));
    }

    [Test] public static async Task Apple_artist_resolved_to_deezer_once()
    {
        var (cat, http) = Make(r => r.RequestUri!.AbsolutePath switch
        {
            "/search/artist" => FakeHttp.Json("""{"data":[{"id":1,"name":"Sabrina Carpenters Cover Band"},{"id":4207,"name":"Sabrina Carpenter"}]}"""),
            "/artist/4207/related" => FakeHttp.Json("""{"data":[{"id":77,"name":"Olivia Rodrigo","nb_fan":100}]}"""),
            "/artist/4207/top" => FakeHttp.Json(DeezerChart),
            _ => new HttpResponseMessage(HttpStatusCode.NotFound),
        });
        var rel = await cat.RelatedArtistsAsync("am:390647681", "Sabrina Carpenter", default);
        Assert.Equal("77", rel.Single().Id);
        await cat.ArtistTopAsync("am:390647681", "Sabrina Carpenter", 3, new[] { 132 }, null, default);
        Assert.Equal(1, http.Requests.Count(r => r.Contains("/search/artist")), "name lookup cached");
        await cat.ArtistTopAsync("4207", "Sabrina Carpenter", 3, new[] { 132 }, null, default);
        Assert.Equal(1, http.Requests.Count(r => r.Contains("/search/artist")), "Deezer ids need no lookup");
    }

    [Test] public static async Task Apple_track_refresh_gets_isrc_and_keeps_preview()
    {
        var (cat, _) = Make(r => r.RequestUri!.AbsolutePath switch
        {
            "/search" => FakeHttp.Json("""{"data":[{"id":321,"title":"Espresso","artist":{"id":4207,"name":"Sabrina Carpenter"}}]}"""),
            "/track/321" => FakeHttp.Json("""{"id":321,"isrc":"USUM72401994","release_date":"2024-04-11","preview":"https://dz/new.mp3"}"""),
            _ => new HttpResponseMessage(HttpStatusCode.NotFound),
        });
        var t = T.Track("it:11", 132, "am:1", year: null) with { Title = "Espresso", Artist = "Sabrina Carpenter", PreviewUrl = "https://a/p.m4a" };
        var fresh = await cat.RefreshAsync(t, default);
        Assert.Equal("USUM72401994", fresh!.Isrc);
        Assert.Equal("https://a/p.m4a", fresh.PreviewUrl);
        Assert.Equal(2024, fresh.Year);
        Assert.Equal("it:11", fresh.Key);
    }
}

public static class UpgradeTests
{
    [Test] public static void Purge_removes_unjudged_connection_country_chart_tracks_once()
    {
        var store = new AppStore(Tmp.Dir());
        var cache = new ClipCache(store, new HttpClient(), new DemoCatalog("http://x"), null);
        Track Src(string key, string source) => (store.Tracks[key] = T.Track(key, 1, "a") with { Source = source });
        Src("dz:cr1", "chart:132"); Src("dz:cr2", "chart:132"); Src("dz:rel", "artist:9"); Src("it:us", "apple:132");
        store.Model("me").Seen.Add("dz:cr2");
        File.WriteAllBytes(Path.Combine(store.ClipDir, "dz_cr1.mp3"), new byte[10]);
        store.Clips["dz:cr1"] = new ClipEntry { TrackKey = "dz:cr1", FileName = "dz_cr1.mp3", Bytes = 10 };

        Assert.Equal(1, Maintenance.PurgeIpCharts(store, cache));
        Assert.False(store.Tracks.ContainsKey("dz:cr1"));
        Assert.True(store.Tracks.ContainsKey("dz:cr2") && store.Tracks.ContainsKey("dz:rel") && store.Tracks.ContainsKey("it:us"));
        Assert.False(cache.Has("dz:cr1"));

        Src("dz:cr3", "chart:132");
        Assert.Equal(0, Maintenance.PurgeIpCharts(store, cache), "runs once");
    }
}

public static class RenameTests
{
    [Test] public static void Old_GutCheck_data_moves_to_HookMe_once()
    {
        var root = Tmp.Dir();
        Directory.CreateDirectory(Path.Combine(root, "GutCheck"));
        File.WriteAllText(Path.Combine(root, "GutCheck", "runs.json"), "[]");
        var dir = AppPaths.DataDir(root, demo: false);
        Assert.Equal(Path.Combine(root, "HookMe"), dir);
        Assert.True(File.Exists(Path.Combine(dir, "runs.json")));
        Assert.False(Directory.Exists(Path.Combine(root, "GutCheck")));

        Directory.CreateDirectory(Path.Combine(root, "GutCheck"));           // a stray old folder never overwrites new data
        Assert.Equal(dir, AppPaths.DataDir(root, demo: false));
        Assert.True(File.Exists(Path.Combine(dir, "runs.json")));
        Assert.Equal(Path.Combine(root, "HookMe-demo"), AppPaths.DataDir(root, demo: true));
    }
}
