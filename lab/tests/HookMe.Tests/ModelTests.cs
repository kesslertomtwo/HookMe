namespace HookMe.Tests;

static class T
{
    public static Track Track(string key, int genre, string artist, int rank = 10_000, int? year = 2015) => new()
    {
        Key = key, Title = "Song " + key, Artist = "Artist " + artist, ArtistId = artist, Rank = rank, Year = year,
        Genres = new HashSet<int> { genre },
    };
}

public static class PreferenceTests
{
    [Test] public static void ReactionWeight_fast_beats_slow_and_is_clamped()
    {
        Assert.True(PreferenceModel.ReactionWeight(500, 4000) > PreferenceModel.ReactionWeight(3500, 4000));
        Assert.Near(1.5, PreferenceModel.ReactionWeight(1, 4000), 0.001);
        Assert.Equal(0.6, PreferenceModel.ReactionWeight(60000, 4000));
        Assert.Equal(1.0, PreferenceModel.ReactionWeight(0, 4000), "unknown timing is neutral");
    }

    [Test] public static void Love_moves_artist_more_than_keep()
    {
        var a = new PreferenceModel(); var b = new PreferenceModel();
        a.ApplyVote(T.Track("x", 1, "art"), Vote.Love, 1000, 4000, Mood.Any);
        b.ApplyVote(T.Track("x", 1, "art"), Vote.Keep, 1000, 4000, Mood.Any);
        Assert.True(a.Get("*", "a:artistart")!.Mean > b.Get("*", "a:artistart")!.Mean);
        Assert.True(a.Loved.Contains("x") && a.Kept.Contains("x") && b.Kept.Contains("x") && !b.Loved.Contains("x"));
    }

    [Test] public static void NotThis_hurts_artist_but_not_genre()
    {
        var m = new PreferenceModel();
        m.ApplyVote(T.Track("x", 7, "art"), Vote.NotThis, 1000, 4000, Mood.Any);
        Assert.True(m.Get("*", "a:artistart")!.Mean < 0.5);
        Assert.True(m.Get("*", "g:7")!.Mean >= 0.5, "genre should be neutral-to-positive");
        Assert.True(m.Rejected.Contains("x"));
    }

    [Test] public static void KillGenre_sinks_genre()
    {
        var m = new PreferenceModel();
        m.ApplyVote(T.Track("x", 7, "art"), Vote.KillGenre, 1000, 4000, Mood.Any);
        Assert.True(m.GenreMean(7) < 0.3);
    }

    [Test] public static void Skip_marks_seen_without_learning()
    {
        var m = new PreferenceModel();
        m.ApplyVote(T.Track("x", 7, "art"), Vote.Skip, 1000, 4000, Mood.Any);
        Assert.True(m.Seen.Contains("x"));
        Assert.Equal(0, m.Contexts.Count);
    }

    [Test] public static void Mood_votes_stay_mostly_in_their_mood()
    {
        var m = new PreferenceModel();
        for (int i = 0; i < 4; i++) m.ApplyVote(T.Track("x" + i, 5, "art"), Vote.Love, 800, 4000, Mood.HighDark);
        var (a1, b1) = m.Blended(Mood.HighDark, "g:5");
        var (a2, b2) = m.Blended(Mood.LowBright, "g:5");
        Assert.True(a1 / (a1 + b1) > a2 / (a2 + b2), "own mood should be more confident");
        Assert.True(a2 / (a2 + b2) > 0.5, "global evidence still leaks into other moods");
    }

    [Test] public static void Decay_moves_toward_neutral_keeping_direction()
    {
        var m = new PreferenceModel();
        m.ApplyVote(T.Track("x", 5, "art"), Vote.Love, 800, 4000, Mood.Any);
        var before = m.Get("*", "a:artistart")!.Evidence;
        m.Decay(0.5);
        var st = m.Get("*", "a:artistart")!;
        Assert.Near(before * 0.5, st.Evidence, 1e-9);
        Assert.True(st.Mean > 0.5);
    }

    [Test] public static void TopArtists_returns_only_liked()
    {
        var m = new PreferenceModel();
        m.ApplyVote(T.Track("x", 5, "good"), Vote.Love, 800, 4000, Mood.Any);
        m.ApplyVote(T.Track("y", 5, "bad"), Vote.NotThis, 800, 4000, Mood.Any);
        var top = m.TopArtists(Mood.Any, 5).Select(t => t.artistKey).ToList();
        Assert.True(top.Contains("artistgood") && !top.Contains("artistbad"));
    }

    [Test] public static void Features_include_decade_and_pop_bucket()
    {
        var f = PreferenceModel.Features(T.Track("x", 3, "a", rank: 999_999, year: 1987)).ToList();
        Assert.True(f.Contains("g:3") && f.Contains("a:artista") && f.Contains("e:1980") && f.Contains("p:4"));
    }
}

public static class SelectorTests
{
    static readonly Settings S = new();

    [Test] public static void SampleBeta_has_correct_mean()
    {
        var sel = new Selector(new Random(42));
        double sum = 0; for (int i = 0; i < 20000; i++) sum += sel.SampleBeta(3, 7);
        Assert.Near(0.3, sum / 20000, 0.01);
        sum = 0; for (int i = 0; i < 20000; i++) sum += sel.SampleBeta(0.5, 0.5);
        Assert.Near(0.5, sum / 20000, 0.02, "shape<1 branch");
    }

    [Test] public static void Hated_genre_and_rejected_track_score_zero()
    {
        var m = new PreferenceModel(); m.Rejected.Add("r");
        var sel = new Selector(new Random(1));
        var s = new Settings { HatedGenres = { 9 } };
        Assert.Equal(0.0, sel.Score(T.Track("h", 9, "a"), new[] { m }, Mood.Any, s, false));
        Assert.Equal(0.0, sel.Score(T.Track("r", 1, "a"), new[] { m }, Mood.Any, s, false));
    }

    [Test] public static void Liked_genre_outscores_disliked()
    {
        var m = new PreferenceModel();
        for (int i = 0; i < 3; i++) { m.ApplyVote(T.Track("l" + i, 1, "x" + i), Vote.Keep, 900, 4000, Mood.Any); m.ApplyVote(T.Track("d" + i, 2, "y" + i), Vote.KillGenre, 900, 4000, Mood.Any); }
        var sel = new Selector(new Random(1));
        Assert.True(sel.Score(T.Track("n1", 1, "z"), new[] { m }, Mood.Any, S, false) > sel.Score(T.Track("n2", 2, "z"), new[] { m }, Mood.Any, S, false));
    }

    [Test] public static void Popularity_slider_prefers_matching_rank()
    {
        var m = new PreferenceModel(); var sel = new Selector(new Random(1));
        var indie = new Settings { Popularity = 0 }; var star = new Settings { Popularity = 1 };
        Track small = T.Track("s", 1, "a", rank: 50), big = T.Track("b", 1, "a", rank: 900_000);
        Assert.True(sel.Score(small, new[] { m }, Mood.Any, indie, false) > sel.Score(big, new[] { m }, Mood.Any, indie, false));
        Assert.True(sel.Score(big, new[] { m }, Mood.Any, star, false) > sel.Score(small, new[] { m }, Mood.Any, star, false));
    }

    [Test] public static void Adventure_raises_unknown_tracks()
    {
        var m = new PreferenceModel(); var sel = new Selector(new Random(1));
        var t = T.Track("u", 77, "never-heard");
        Assert.True(sel.Score(t, new[] { m }, Mood.Any, new Settings { Adventure = 1 }, false) > sel.Score(t, new[] { m }, Mood.Any, new Settings { Adventure = 0 }, false));
    }

    [Test] public static void Range_spreads_genres_and_artists_are_not_repeated()
    {
        var m = new PreferenceModel();
        for (int i = 0; i < 4; i++) m.ApplyVote(T.Track("seed" + i, 1, "s" + i), Vote.Love, 800, 4000, Mood.Any);
        var pool = Enumerable.Range(0, 10).Select(i => T.Track("g1-" + i, 1, "a" + i))
            .Concat(Enumerable.Range(0, 10).Select(i => T.Track("g2-" + i, 2, "b" + i))).ToList();
        int Genre2(double range) => new Selector(new Random(3)).Pick(pool, 8, new[] { m }, Mood.Any, new Settings { Range = range }, sampled: false)
            .Count(t => t.Genres.Contains(2));
        Assert.True(Genre2(1) > Genre2(0), "wide range should mix in the other genre");

        var sameArtist = Enumerable.Range(0, 5).Select(i => T.Track("same" + i, 1, "one")).Append(T.Track("other", 1, "two")).ToList();
        var picks = new Selector(new Random(3)).Pick(sameArtist, 2, new[] { m }, Mood.Any, S, sampled: false);
        Assert.Equal(2, picks.Select(p => p.ArtistId).Distinct().Count());
    }

    [Test] public static void Duo_least_misery()
    {
        var a = new PreferenceModel(); var b = new PreferenceModel();
        for (int i = 0; i < 3; i++)
        {
            a.ApplyVote(T.Track("p" + i, 1, "x" + i), Vote.Love, 800, 4000, Mood.Any);
            b.ApplyVote(T.Track("q" + i, 1, "y" + i), Vote.KillGenre, 800, 4000, Mood.Any);
            a.ApplyVote(T.Track("r" + i, 2, "z" + i), Vote.Keep, 800, 4000, Mood.Any);
            b.ApplyVote(T.Track("s" + i, 2, "w" + i), Vote.Keep, 800, 4000, Mood.Any);
        }
        var sel = new Selector(new Random(1));
        Assert.True(sel.Score(T.Track("n", 2, "k"), new[] { a, b }, Mood.Any, S, false) > sel.Score(T.Track("m", 1, "k"), new[] { a, b }, Mood.Any, S, false));
    }

    [Test] public static void SessionSize_matches_budget_and_clamps()
    {
        Assert.Equal(39, Selector.SessionSize(new Settings { BudgetMinutes = 3, SampleSeconds = 4 }, 1500));
        Assert.Equal(8, Selector.SessionSize(new Settings { BudgetMinutes = 0.1, SampleSeconds = 4 }, 1500));
        Assert.True(Selector.SessionSize(new Settings { BudgetMinutes = 3, SampleSeconds = 4 }, 8000) < 39, "slow deciders get fewer samples");
    }
}
