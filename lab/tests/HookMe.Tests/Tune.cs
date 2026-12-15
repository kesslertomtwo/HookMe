namespace HookMe.Tests;

/// <summary>One-at-a-time parameter sweep on a tuning world; the chosen values are then checked on a different world.</summary>
static class Tune
{
    static double Score(int seed, int users = 24)
    {
        var w = new SimWorld(seed);
        double sum = 0;
        for (int i = 0; i < users; i++)
        {
            var u = new SimUser(w, Enumerable.Range(0, SimWorld.Styles).OrderBy(_ => w.Rng.Next()).Take(2));
            var r = Simulator.Solo(w, u, Simulator.Algo.TasteMap, 2, seed * 100 + i);
            sum += 0.6 * r[0].Precision + 0.4 * r[1].Precision;
        }
        return sum / users;
    }

    public static void Run()
    {
        void Try(string name, Action set, Action reset)
        {
            set(); var s = Score(7); reset();
            Console.WriteLine($"{name,-28} {s:P1}");
        }
        var d = TasteGP.DefaultParams;
        if (Environment.GetEnvironmentVariable("TUNE2") == "1")
        {
            foreach (var v in new[] { 0.12, 0.18, 0.25 }) Try($"length scale {v}", () => d.LengthScaleFactor = v, () => d.LengthScaleFactor = 0.5);
            Console.WriteLine("validation world (seed 3):");
            Console.WriteLine($"  old defaults               {Score(3):P1}");
            d.LengthScaleFactor = 0.2; PlaylistRanker.Caution = 0.3; PlaylistRanker.Lambda = 0.15;
            Console.WriteLine($"  tuned (ℓ .2, caution .3, diversity .15)  {Score(3):P1}   tuning world {Score(7):P1}");
            return;
        }
        Console.WriteLine($"{"baseline",-28} {Score(7):P1}");
        foreach (var v in new[] { 0.0, 0.25, 1.0 }) Try($"caution {v}", () => PlaylistRanker.Caution = v, () => PlaylistRanker.Caution = 0.5);
        foreach (var v in new[] { 0.0, 0.1, 0.5 }) Try($"diversity {v}", () => PlaylistRanker.Lambda = v, () => PlaylistRanker.Lambda = 0.25);
        foreach (var v in new[] { 0.25, 1.0, 2.0 }) Try($"length scale {v}", () => d.LengthScaleFactor = v, () => d.LengthScaleFactor = 0.5);
        foreach (var v in new[] { 0.3, 0.8 }) Try($"audio var {v}", () => d.AudioVar = v, () => d.AudioVar = 0.55);
        foreach (var v in new[] { 0.2, 0.8 }) Try($"meta var {v}", () => d.MetaVar = v, () => d.MetaVar = 0.45);
    }
}
