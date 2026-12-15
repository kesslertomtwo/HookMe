using Microsoft.Extensions.Logging.Abstractions;

namespace HookMe.Tests;

public static class CalibrationTests
{
    static List<CalibrationMath.Sample> FromSim(SimWorld w, bool noiseOnly, int lists = 24)
    {
        var rng = new Random(5);
        var samples = new List<CalibrationMath.Sample>();
        var stats = new FeatureStats();
        var vectors = w.Tracks.ToDictionary(t => t.Key, t => noiseOnly ? Enumerable.Range(0, 28).Select(_ => (float)w.N()).ToArray() : t.Audio!);
        foreach (var v in vectors.Values) stats.Add(v);
        var byStyle = w.Tracks.GroupBy(t => w.StyleOf[t.Key]).ToDictionary(g => g.Key, g => g.ToList());
        for (int p = 0; p < lists; p++)
        {
            var style = byStyle[rng.Next(SimWorld.Styles)];
            foreach (var t in style.OrderBy(_ => rng.Next()).GroupBy(t => t.ArtistId).Select(g => g.First()).Take(15))
                samples.Add(new($"pl{p}", stats.Standardize(vectors[t.Key])!, t.ArtistKey, t.Genres));
        }
        return samples;
    }

    [Test] public static void Informative_fingerprint_scores_well_and_noise_scores_chance()
    {
        var w = new SimWorld(3, tracks: 1200);
        var good = CalibrationMath.Evaluate(FromSim(w, false));
        Assert.True(good.AucRaw > 0.65, $"raw {good.AucRaw}");
        Assert.True(good.AucWeighted >= good.AucRaw - 0.03, $"held-out weighted {good.AucWeighted} vs raw {good.AucRaw}");
        Assert.True(good.AudioTrust > 0.4 && good.Telling.Count == 5 && good.Weights.Length == 28);
        var noise = CalibrationMath.Evaluate(FromSim(w, true));
        Assert.True(Math.Abs(noise.AucRaw - 0.5) < 0.05 && Math.Abs(noise.AucWeighted - 0.5) < 0.06, $"noise raw {noise.AucRaw} weighted {noise.AucWeighted}");
        Assert.True(noise.AudioTrust < 0.25, "no signal → little trust in sound");
    }

    [Test] public static void Fisher_weights_favour_dimensions_that_separate_playlists()
    {
        var s = new List<CalibrationMath.Sample>();
        var rng = new Random(2);
        for (int p = 0; p < 10; p++)
            for (int i = 0; i < 8; i++)
                s.Add(new($"p{p}", new[] { p + 0.1 * rng.NextDouble(), rng.NextDouble() * 10 }, $"a{p}-{i}", new HashSet<int>()));
        var w = CalibrationMath.Weights(s);
        Assert.True(w[0] > 2 * w[1], $"{w[0]:F2} vs {w[1]:F2}");
        Assert.Near(0.38, CalibrationMath.Trust(0.6), 1e-9, "trust maps AUC .6 → .38");
    }

    [Test] public static async Task Service_gathers_playlists_waits_for_fingerprints_and_applies()
    {
        var store = new AppStore(Tmp.Dir());
        var cat = new DemoCatalog("http://demo");
        var http = new HttpClient(new FakeHttp(r => FakeHttp.Bytes(DemoCatalog.Wav(r.RequestUri!.Segments[^1]), "audio/wav")));
        var cache = new ClipCache(store, http, cat, null);
        var pf = new Prefetcher(store, new Discovery(cat, store, new Random(1)), cache, NullLogger<Prefetcher>.Instance);
        var cal = new CalibrationService(store, cat, cache, pf);
        double before = TasteGP.DefaultParams.AudioVar;
        try
        {
            var run = cal.RunAsync(default);
            // Play the browser's part: fingerprint whatever calibration clips are cached, with a playlist-dependent vector.
            var rng = new Random(1);
            for (int i = 0; i < 400 && !run.IsCompleted; i++)
            {
                foreach (var k in store.Locked(() => store.Clips.Keys.ToList()))
                {
                    var t = store.Tracks[k];
                    Assert.True(pf.Protected().Contains(k), "calibration clips are protected while pending");
                    Assert.False(Prefetcher.Wanted(t, new[] { store.Model("me") }, new Settings()), "never sampled");
                    int g = int.Parse(t.Source.Split(':')[1].Split('-')[0]);
                    store.SetAudio(k, Enumerable.Range(0, 28).Select(d => (float)((d == g % 28 ? 5 : 0) + rng.NextDouble())).ToArray());
                }
                await Task.Delay(100);
            }
            await run;
            Assert.Equal("done", cal.Status);
            Assert.True(cal.Result!.Playlists >= 5 && cal.Result.Tracks >= 40, $"{cal.Result.Playlists} playlists, {cal.Result.Tracks} tracks");
            Assert.Equal(0, store.Clips.Count, "clips deleted after fingerprinting");
            Assert.True(store.AudioWeights is { Length: 28 });
            Assert.Equal(cal.Result.AudioTrust, TasteGP.DefaultParams.AudioVar);
        }
        finally { TasteGP.DefaultParams.AudioVar = before; }
    }
}
