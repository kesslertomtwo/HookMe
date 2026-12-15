using System.Text.Json;

namespace HookMe.Tests;

/// <summary>
/// Golden vectors for the browser engine (engine/taste.js): `--fixtures path.json` writes what the C# reference computes
/// for a fixed scenario; tests/engine.test.mjs checks the JS port gives the same numbers.
/// </summary>
public static class Fixtures
{
    static object ItemDto(Item x) => new
    {
        key = x.Key, audio = x.Audio, genres = x.Genres.OrderBy(g => g).ToArray(), artistKey = x.ArtistKey, pop = x.Pop, year = x.Year, lang = x.Lang,
        ctx = x.Ctx,
    };

    public static void Write(string path)
    {
        var rng = new Random(42);
        string[] langs = { "en", "es", Lang.Unknown };
        var tracks = new List<Track>();
        var items = new Dictionary<string, Item>();
        for (int i = 0; i < 30; i++)
        {
            var t = new Track
            {
                Key = $"t{i}", Title = $"Song {i}", Artist = $"Artist {i % 9}", Rank = rng.Next(1, 1_000_000), Year = i % 7 == 0 ? null : 1970 + rng.Next(55),
                Genres = new HashSet<int> { 1 + i % 5 },
            };
            if (i % 4 == 0) t.Genres.Add(1 + (i + 2) % 5);
            tracks.Add(t);
            var audio = i % 6 == 5 ? null : Enumerable.Range(0, 28).Select(_ => Math.Round(rng.NextDouble() * 4 - 2, 4)).ToArray();
            var ctx = i % 3 == 0 ? new Dictionary<string, double> { ["w" + i % 4] = 0.6, ["w" + (i + 1) % 4] = 0.8 } : null;
            items[t.Key] = new Item(t.Key, audio, t.Genres, t.ArtistKey, Math.Round(t.Popularity, 6), t.Year, langs[i % 3], ctx);
        }
        Item Of(Track t) => items[t.Key];
        var moods = new[] { Mood.Any, Mood.HighBright, Mood.LowDark };
        var votes = new[] { Vote.Love, Vote.Keep, Vote.NotThis, Vote.KillGenre, Vote.Skip, Vote.Hooked };
        List<TasteGP.Obs> Obs(int seed, int n)
        {
            var r = new Random(seed);
            return Enumerable.Range(0, n).Select(i =>
            {
                var v = votes[r.Next(votes.Length)];
                return new TasteGP.Obs(items[$"t{r.Next(30)}"], TasteGP.Reward(v), TasteGP.Noise(v, r.Next(300, 4000), 4000, r.Next(3)), moods[r.Next(3)]);
            }).ToList();
        }
        var settings = new Settings { LovedGenres = new() { 2 }, Popularity = 0.4 };
        var prior = TasteService.Prior(settings);
        var obsA = Obs(1, 14); var obsB = Obs(2, 9);
        var gpA = new TasteGP(obsA, prior, Mood.HighBright, TasteGP.DefaultParams.Clone());
        var gpB = new TasteGP(obsB, prior, Mood.HighBright, TasteGP.DefaultParams.Clone());
        var fitted = TasteGP.Fitted(obsA, prior, Mood.HighBright);

        object PickCase(string name, IReadOnlyList<TasteGP> gps, Acquisition.Context c, int n)
        {
            var trace = new List<PickTrace>();
            var (picks, phase) = Acquisition.Pick(tracks, n, gps, Of, c, trace);
            return new
            {
                name, n, models = gps.Count == 1 ? "A" : "AB",
                ctx = new { progress = c.Progress, adventure = c.Adventure, playlistLength = c.PlaylistLength, recentPositives = c.RecentPositives,
                            historyCount = c.HistoryCount, recentGenres = c.RecentGenres?.Select(g => g.OrderBy(x => x).ToArray()), range = c.Range },
                phase = phase.ToString(), picks = picks.Select(p => p.Key), trace = trace.Select(t => new { t.Mode, t.Mu, t.Sd, t.PLike, t.Capped, t.GenreRepeats }),
            };
        }
        IReadOnlySet<int> G(params int[] g) => g.ToHashSet();
        var cases = new[]
        {
            PickCase("probe solo", new[] { gpA }, new(0.0, 0.35, 30, new List<bool>(), 0), 4),
            PickCase("focus duo", new[] { gpA, gpB }, new(0.5, 0.35, 30, new List<bool> { true, false, true }, 20), 4),
            PickCase("guard solo", new[] { gpA }, new(0.6, 0.35, 30, new List<bool> { false, false, false, true }, 0), 2),
            PickCase("explore capped", new[] { gpA }, new(0.6, 0.7, 30, new List<bool> { true, true, true, true, true }, 5, new[] { G(1), G(1, 3), G(2) }, 1.0), 5),
            PickCase("focus one lane", new[] { gpA, gpB }, new(0.4, 0.2, 10, new List<bool> { true }, 80, new[] { G(4), G(4), G(4) }, 0.0), 3),
        };

        var pairs = new[] { (0, 1), (0, 4), (3, 6), (5, 11), (8, 12), (2, 2) };
        var fixture = new
        {
            items = items.Values.Select(ItemDto),
            tracks = tracks.Select(t => new { key = t.Key, artistKey = t.ArtistKey, genres = t.Genres.OrderBy(g => g).ToArray() }),
            prior = new { lovedGenres = settings.LovedGenres, popularity = settings.Popularity },
            obsA = obsA.Select(o => new { key = o.X.Key, y = o.Y, noise = o.Noise, mood = o.Mood.ToString() }),
            obsB = obsB.Select(o => new { key = o.X.Key, y = o.Y, noise = o.Noise, mood = o.Mood.ToString() }),
            kernel = pairs.Select(p => new { a = $"t{p.Item1}", b = $"t{p.Item2}", k = gpA.ItemKernel(items[$"t{p.Item1}"], items[$"t{p.Item2}"]) }),
            logMarginalA = gpA.LogMarginal,
            predictA = items.Values.Select(x => { var (mu, sd) = gpA.Predict(x); return new { key = x.Key, mu, sd }; }),
            fitted = new { fitted.Kernel.AudioVar, fitted.Kernel.MetaVar, fitted.Kernel.WContext, fitted.LogMarginal },
            fantasize = new { key = "t3", after = items.Values.Take(5).Select(x => { var (mu, sd) = gpA.Fantasize(items["t3"]).Predict(x); return new { key = x.Key, mu, sd }; }) },
            joint = new[] { new[] { (0.5, 0.2), (0.1, 0.3) }, new[] { (-0.2, 0.1), (0.7, 0.4) }, new[] { (0.3, 0.25) } }
                .Select(p => { var (mu, sd) = Acquisition.Joint(p); return new { inp = p.Select(x => new[] { x.Item1, x.Item2 }), mu, sd }; }),
            normalCdf = new[] { -3.0, -1.2, 0, 0.4, 2.5 }.Select(z => new { z, p = TasteGP.NormalCdf(z) }),
            noise = new[] { (Vote.Keep, 800), (Vote.Skip, 0), (Vote.Love, 6000) }.Select(v => new { vote = v.Item1.ToString(), rt = v.Item2, ago = 2, n = TasteGP.Noise(v.Item1, v.Item2, 4000, 2) }),
            explore = new[] { (0.0, 0.35, 0), (0.5, 0.9, 30), (0.9, 0.1, 200) }.Select(e => new { progress = e.Item1, adventure = e.Item2, history = e.Item3,
                p = Acquisition.ExploreChance(new(e.Item1, e.Item2, 30, new List<bool>(), e.Item3)) }),
            cases,
        };
        File.WriteAllText(path, JsonSerializer.Serialize(fixture, new JsonSerializerOptions { IncludeFields = true, WriteIndented = false }));
        Console.WriteLine($"wrote {path}");
    }
}
