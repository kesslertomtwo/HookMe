using System.Collections.Concurrent;

namespace HookMe;

public sealed class Session
{
    public required RunRecord Run { get; init; }
    public required List<string> ProfileIds { get; init; }
    public Mood Mood { get; init; }
    public int Planned { get; init; }
    public List<string> Served { get; } = new();
    public List<(string a, string b)> Pairs { get; set; } = new();
    /// <summary>Converge mode: a second phone joins with this code and votes on its own.</summary>
    public bool Converge { get; init; }
    public string? JoinCode { get; init; }
    public string? NowKey { get; set; }        // what the host phone is playing right now
    public double? NowOffset { get; set; }
    public int NowIndex { get; set; }
    public Acquisition.Phase LastPhase { get; set; }
    internal (int votes, ConvergeView view)? MatchCache { get; set; }
    public HashSet<string> Lost { get; } = new();   // clips the browser couldn't load; replaced, never re-served
}

/// <summary>HookOffset: where similar listeners got hooked, if any (the browser plays that spot).</summary>
public sealed record PlayerView(string Id, string Name);

/// <summary>What the second phone polls: the current sample, who voted what on it, and the running match.</summary>
public sealed record NowView(string Phase, string? Key, int Index, int Planned, List<PlayerView> Players,
                             Dictionary<string, Vote> Votes, ConvergeView? Match, string? RunId, string? JoinCode);

public sealed record SampleDto(string Key, string ClipUrl, double? Offset, string Title, string Artist, List<string> Genres, double? HookOffset = null, bool NeedsAudio = false);

public sealed class SessionService
{
    readonly AppStore _store;
    readonly Prefetcher _prefetcher;
    readonly ClipCache _cache;
    readonly Discovery _discovery;
    readonly PlaylistBuilder _builder;
    readonly ConcurrentDictionary<string, Session> _sessions = new();
    readonly ConcurrentDictionary<string, (string runId, string? code)> _done = new();   // finished sessions, so the partner sees "done"
    readonly Random _rng = new();
    readonly TasteService _taste;

    /// <summary>Diagnostics trail (null in most tests).</summary>
    public DiagLog? Diag { get; set; }

    public SessionService(AppStore store, Prefetcher prefetcher, ClipCache cache, Discovery discovery, PlaylistBuilder builder)
    {
        _store = store; _prefetcher = prefetcher; _cache = cache; _discovery = discovery; _builder = builder;
        _taste = new TasteService(store);
        _prefetcher.Protected = () =>
        {
            var keep = _sessions.Values.SelectMany(s => { lock (s) return s.Served.ToList(); }).ToHashSet();
            keep.UnionWith(CrowdKeep());
            return keep;
        };
    }

    /// <summary>Clips someone got hooked on that another listener hasn't heard yet: worth keeping for them.</summary>
    IEnumerable<string> CrowdKeep() => _store.Locked(() =>
    {
        var profiles = _store.Profiles.Select(p => p.Id).ToList();
        return _store.HookMarks
            .Where(kv => profiles.Any(p => !_store.Model(p).Seen.Contains(kv.Key)))
            .OrderByDescending(kv => kv.Value.Max(m => m.At)).Take(200).Select(kv => kv.Key).ToList();
    });

    /// <summary>
    /// For the listeners in a session: tracks other, similar listeners got hooked on → a score boost and the spot
    /// they were hooked at (from the most similar of them).
    /// </summary>
    internal Dictionary<string, (double boost, double offset)> Crowd(IReadOnlyList<string> listeners) => _store.Locked(() =>
    {
        var result = new Dictionary<string, (double, double)>();
        var sims = new Dictionary<string, double>();
        double Sim(string other) => sims.TryGetValue(other, out var v) ? v
            : sims[other] = listeners.Average(l => Similarity.Between(_store.Model(l), _store.Model(other)));
        foreach (var (key, marks) in _store.HookMarks)
        {
            var others = marks.Where(m => !listeners.Contains(m.ProfileId)).ToList();
            if (others.Count == 0) continue;
            var best = others.MaxBy(m => Sim(m.ProfileId))!;
            double weight = others.Sum(m => Sim(m.ProfileId));
            if (weight <= 0.05) continue;
            result[key] = (Math.Min(0.2, 0.12 * weight), best.OffsetSec);
        }
        return result;
    });

    List<PreferenceModel> Models(Session s) => s.ProfileIds.Select(_store.Model).ToList();
    Settings Settings(Session s) => _store.Profile(s.ProfileIds[0]).Settings;

    public Session Get(string id) => _sessions.TryGetValue(id, out var s) ? s : throw new KeyNotFoundException("Session not found");

    public Session Start(List<string> profileIds, Mood mood, bool converge = false)
    {
        if (profileIds.Count is < 1 or > 2) throw new ArgumentException("One or two profiles");
        if (converge && profileIds.Count != 1) throw new ArgumentException("Converge mode starts with the host only; the partner joins with the code");
        if (profileIds.Distinct().Count() != profileIds.Count) throw new ArgumentException("Pick two different people");
        var primary = _store.Profile(profileIds[0]);
        foreach (var id in profileIds)
        {
            var p = _store.Profile(id);
            _store.Locked(() => { _store.Model(id).Decay(); p.Runs++; });
        }
        _prefetcher.ActiveProfiles = profileIds.ToList();
        var run = new RunRecord { Id = Guid.NewGuid().ToString("n")[..12], ProfileIds = profileIds.ToList(), Mood = mood, StartedAt = DateTimeOffset.UtcNow };
        var s = new Session
        {
            Run = run, ProfileIds = profileIds, Mood = mood, Planned = Selector.SessionSize(primary.Settings, primary.AvgDecisionMs),
            Converge = converge, JoinCode = converge ? NewCode() : null,
        };
        _sessions[run.Id] = s;
        Diag?.Event("session_start", new
        {
            run = run.Id, app = AppInfo.Version, converge, mood, planned = s.Planned,
            profiles = profileIds.Select(id => new { id, name = _store.Profile(id).Name, runs = _store.Profile(id).Runs, votes = _store.Locked(() => _store.Model(id).Seen.Count) }),
            settings = primary.Settings, ready = _prefetcher.ReadyTracks().Count,
        });
        return s;
    }

    string NewCode()
    {
        while (true)
        {
            var c = Random.Shared.Next(1000, 10000).ToString();
            if (!_sessions.Values.Any(x => x.JoinCode == c)) return c;
        }
    }

    /// <summary>Partner's phone joins a converge session. Rejoining (e.g. after a page reload) is fine.</summary>
    public Session Join(string code, string profileId)
    {
        var s = _sessions.Values.FirstOrDefault(x => x.Converge && x.JoinCode == code) ?? throw new KeyNotFoundException("No open session with that code");
        var p = _store.Profile(profileId);
        lock (s)
        {
            if (s.ProfileIds.Contains(profileId))
            {
                if (s.ProfileIds[0] == profileId) throw new ArgumentException("That's the host's profile: pick yours");
                return s;
            }
            if (s.ProfileIds.Count >= 2) throw new InvalidOperationException("This session already has two listeners");
            s.ProfileIds.Add(profileId);
        }
        _store.Locked(() => { _store.Model(profileId).Decay(); p.Runs++; });
        lock (s) s.Run.ProfileIds.Add(profileId);
        _prefetcher.ActiveProfiles = s.ProfileIds.ToList();
        _prefetcher.Kick();   // bridge artists between the two tastes start arriving
        return s;
    }

    public void SetNow(string id, string key, double? offset)
    {
        var s = Get(id);
        lock (s) { if (s.NowKey != key) s.NowIndex++; s.NowKey = key; s.NowOffset = offset; }
    }

    public NowView Now(string id)
    {
        if (_done.TryGetValue(id, out var d))
            return new NowView("done", null, 0, 0, new(), new(), null, d.runId, d.code);
        var s = Get(id);
        lock (s)
        {
            var players = s.ProfileIds.Select(p => new PlayerView(p, _store.Profile(p).Name)).ToList();
            var votes = s.NowKey == null ? new Dictionary<string, Vote>()
                : s.Run.Votes.Where(v => v.TrackKey == s.NowKey).GroupBy(v => v.ProfileId).ToDictionary(g => g.Key, g => g.Last().Vote);
            var phase = s.ProfileIds.Count < 2 && s.Converge ? "waiting" : s.NowKey == null ? "ready" : "playing";
            return new NowView(phase, s.NowKey, s.NowIndex, s.Planned, players, votes, Match(s), null, s.JoinCode);
        }
    }

    /// <summary>Each listener's taste model, including this session's votes so far.</summary>
    internal List<TasteGP> TasteModels(Session s)
    {
        List<(VoteRecord, Mood)> current; lock (s) current = s.Run.Votes.Select(v => (v, s.Mood)).ToList();
        return s.ProfileIds.Select(p => _taste.Build(p, s.Mood, current)).ToList();
    }

    /// <summary>
    /// Live match for a two-listener session (null for solo). With the taste map: how much of the two musical
    /// worlds overlap (over the songs on hand) and how many songs both would very likely enjoy. Cached per vote
    /// count, because both phones poll several times a second.
    /// </summary>
    ConvergeView? Match(Session s)
    {
        if (s.ProfileIds.Count != 2) return null;
        int nVotes; lock (s) nVotes = s.Run.Votes.Count;
        if (s.MatchCache is { } c && c.votes == nVotes) return c.view;
        var (a, b) = (s.ProfileIds[0], s.ProfileIds[1]);
        var sim = _store.Locked(() => Similarity.Between(_store.Model(a), _store.Model(b)));
        var prev = _store.Locked(() => _store.Pairs.GetValueOrDefault(Convergence.PairKey(a, b))?.LastOrDefault(pp => pp.RunId != s.Run.Id)?.Compatibility);
        var view = Convergence.Compute(s.Run, a, b, sim, prev);
        if (_store.Profile(a).Settings.Algorithm != "classic")
        {
            var gps = TasteModels(s);
            var reference = _store.Locked(() => _store.Tracks.Values.Where(t => t.Audio != null || _store.Clips.ContainsKey(t.Key)).Take(400).ToList())
                .Select(_taste.ItemOf).ToList();
            if (reference.Count > 0 && gps.All(g => g.Count >= 6))
            {
                var (overlap, shared) = Acquisition.Overlap(gps[0], gps[1], reference);
                view = Convergence.WithOverlap(view, overlap, shared);
            }
        }
        s.MatchCache = (nVotes, view);
        return view;
    }

    /// <summary>Adaptive: each batch is chosen with everything learned from the votes so far.</summary>
    public async Task<List<SampleDto>> NextAsync(string id, int count, IReadOnlyDictionary<int, string> genreNames, CancellationToken ct)
    {
        var s = Get(id);
        count = Math.Min(count, s.Planned - s.Served.Count);
        if (count <= 0) return new();
        var models = Models(s);
        var settings = Settings(s);
        List<Track> Pool() { lock (s) return _prefetcher.ReadyTracks().Where(t => !s.Served.Contains(t.Key) && !s.Lost.Contains(t.Key)).ToList(); }
        var pool = Pool();
        if (pool.Count < count)
        {
            // First run (or cache drained): fetch just enough to start, then let the background fill the rest.
            await _prefetcher.RunPassAsync(s.Served.Count + count + 6, ct);
            pool = Pool();
        }
        var recent = s.Served.TakeLast(6).Select(k => _store.Tracks.GetValueOrDefault(k)).OfType<Track>();
        var crowd = Crowd(s.ProfileIds);
        var sel = new Selector(_rng);
        // Reserved slots: up to 1 in 5 samples go to songs similar listeners got hooked on (best match first),
        // as long as they pass this listener's own vetoes. They enter only this way, so other people's hooks
        // never crowd out discovery; any beyond the quota wait for a later session.
        var picks = new List<Track>();
        var traces = new List<PickTrace>();
        lock (s)
        {
            int quota = Math.Max(1, s.Planned / 5) - s.Served.Count(k => crowd.ContainsKey(k));
            foreach (var t in pool.Where(t => crowd.ContainsKey(t.Key)).OrderByDescending(t => crowd[t.Key].boost))
            {
                if (picks.Count >= Math.Min(quota, count)) break;
                if (sel.Score(t, models, s.Mood, settings, sampled: false) > 0) { picks.Add(t); traces.Add(new PickTrace(t.Key, "crowd")); }
            }
        }
        var rest = pool.Where(t => !crowd.ContainsKey(t.Key)).ToList();
        if (settings.Algorithm == "classic")
        {
            var more = sel.Pick(rest, count - picks.Count, models, s.Mood, settings, recent);
            picks.AddRange(more);
            traces.AddRange(more.Select(t => new PickTrace(t.Key, "classic")));
        }
        else
        {
            // Taste map: each listener's Gaussian-process model, then probe / focus / fun-guard selection.
            var gps = TasteModels(s);
            List<VoteRecord> votes; lock (s) votes = s.Run.Votes.ToList();
            var recentPos = votes.GroupBy(v => v.TrackKey).Select(g => s.ProfileIds.All(p => g.Any(v => v.ProfileId == p && v.Vote is HookMe.Vote.Love or HookMe.Vote.Keep or HookMe.Vote.Hooked))).ToList();
            int history = gps.Min(g => g.Count) - votes.Select(v => v.TrackKey).Distinct().Count();
            List<IReadOnlySet<int>> recentGenres;
            lock (s) recentGenres = s.Served.TakeLast(Acquisition.GenreWindow).Select(k => _store.Tracks.GetValueOrDefault(k)?.Genres).OfType<IReadOnlySet<int>>().ToList();
            var ctx = new Acquisition.Context(s.Served.Count / (double)Math.Max(1, s.Planned), settings.Adventure, settings.PlaylistLength, recentPos, Math.Max(0, history),
                recentGenres, settings.Range, _rng);
            var (more, phase) = Acquisition.Pick(rest, count - picks.Count, gps, _taste.ItemOf, ctx, Diag == null ? null : traces);
            s.LastPhase = phase;
            picks.AddRange(more);
        }
        int first;
        lock (s) { first = s.Served.Count; s.Served.AddRange(picks.Select(p => p.Key)); }
        if (Diag != null)
            for (int i = 0; i < picks.Count; i++)
            {
                var t = picks[i]; var tr = traces.FirstOrDefault(x => x.Key == t.Key);
                Diag.Event("pick", new
                {
                    run = s.Run.Id, i = first + i, key = t.Key, title = t.Title, artist = t.Artist,
                    genres = t.Genres.Select(g => genreNames.GetValueOrDefault(g, g.ToString())), src = t.Source, seed = t.SeedArtist,
                    lang = t.Language, year = t.Year, rank = t.Rank, fp = t.Audio != null && t.AudioVersion == AudioDescriptor.Version,
                    mode = tr?.Mode, mu = tr?.Mu, sd = tr?.Sd, p = tr?.PLike, score = tr?.Score, capped = tr?.Capped == true ? true : (bool?)null,
                    rep = tr?.GenreRepeats > 0 ? tr.GenreRepeats : (int?)null, pool = pool.Count,
                });
            }
        return picks.Select(t => ToDto(t, genreNames, crowd.TryGetValue(t.Key, out var c) ? c.offset : null)).ToList();
    }

    SampleDto ToDto(Track t, IReadOnlyDictionary<int, string> names, double? hookOffset = null) =>
        new(t.Key, "/clips/" + Uri.EscapeDataString(t.Key), _store.Locked(() => _store.Clips.GetValueOrDefault(t.Key)?.BestOffsetSec),
            t.Title, t.Artist, t.Genres.Select(g => names.GetValueOrDefault(g, "")).Where(n => n != "").ToList(), hookOffset,
            t.Audio == null || t.AudioVersion != AudioDescriptor.Version);

    /// <summary>The browser couldn't play a served clip: free its slot so the session still reaches its planned length.</summary>
    public void MarkLost(string id, string key)
    {
        var s = Get(id);
        lock (s) { if (s.Served.Remove(key)) s.Lost.Add(key); }
        Diag?.Event("lost", new { run = s.Run.Id, key });
        _cache.Remove(key);
    }

    public void Vote(string id, string key, string profileId, Vote vote, int reactionMs, PlayInfo? play = null)
    {
        var s = Get(id);
        if (!s.ProfileIds.Contains(profileId)) throw new ArgumentException("Profile not in session");
        // The partner's phone doesn't play audio, so it can't say where it was: use the host's position.
        if (play?.Offset == null && s.NowKey == key && s.NowOffset is double hostAt) play = (play ?? new PlayInfo()) with { Offset = hostAt };
        var t = _store.Locked(() => _store.Tracks.GetValueOrDefault(key)) ?? throw new KeyNotFoundException("Unknown track");
        var p = _store.Profile(profileId);
        _store.Locked(() =>
        {
            var model = _store.Model(profileId);
            model.ApplyVote(t, vote, reactionMs, p.Settings.SampleSeconds * 1000, s.Mood);
            if (play != null) model.Hook.Record(play, vote, reactionMs, p.Settings.SampleSeconds * 1000);
            if (vote == HookMe.Vote.Hooked && play?.Offset is double at)
            {
                var marks = _store.HookMarks.TryGetValue(key, out var l) ? l : _store.HookMarks[key] = new();
                marks.RemoveAll(m => m.ProfileId == profileId);
                marks.Add(new HookMark(profileId, Math.Round(Math.Max(0, at), 2), DateTimeOffset.UtcNow));
            }
            if (vote != HookMe.Vote.Skip && reactionMs > 0)
                p.AvgDecisionMs = 0.9 * p.AvgDecisionMs + 0.1 * Math.Min(reactionMs, 15000);
            s.Run.Votes.Add(new VoteRecord(key, profileId, vote, reactionMs, DateTimeOffset.UtcNow, play));
        });
        Diag?.Event("vote", new { run = s.Run.Id, key, profile = profileId, vote, rt = reactionMs, at = play?.Offset, picker = play?.Picker, replays = play?.Replays > 0 ? play.Replays : (int?)null });
    }

    /// <summary>"How did this run feel?" Stored with the run and traced, so reports can line it up with what happened.</summary>
    public RunRecord Feedback(string runId, IEnumerable<string> tags, string? note)
    {
        var r = _store.Locked(() => _store.Runs.FirstOrDefault(x => x.Id == runId)) ?? throw new KeyNotFoundException("Unknown run");
        var clean = tags.Select(t => t.Trim()).Where(t => t.Length is > 0 and <= 40).Distinct().Take(12).ToList();
        note = string.IsNullOrWhiteSpace(note) ? null : note.Trim()[..Math.Min(note.Trim().Length, 1000)];
        _store.Locked(() => r.Feedback = new RunFeedback(clean, note, DateTimeOffset.UtcNow));
        _store.SaveAll();
        Diag?.Event("feedback", new { run = runId, tags = clean, note });
        return r;
    }

    public List<(Track a, Track b)> Playoff(string id)
    {
        var s = Get(id);
        var liked = s.Run.Votes.Where(v => v.Vote is HookMe.Vote.Love or HookMe.Vote.Keep or HookMe.Vote.Hooked).Select(v => v.TrackKey).Distinct()
            .Select(k => _store.Tracks.GetValueOrDefault(k)).OfType<Track>().ToList();
        var pairs = PlaylistBuilder.PlayoffPairs(liked, Models(s), s.Mood, Settings(s));
        s.Pairs = pairs.Select(p => (p.a.Key, p.b.Key)).ToList();
        return pairs;
    }

    public void Duel(string id, string winner, string loser)
    {
        var s = Get(id);
        if (!s.Pairs.Any(p => (p.a == winner && p.b == loser) || (p.a == loser && p.b == winner))) throw new ArgumentException("Not a playoff pair");
        var (w, l) = _store.Locked(() => (_store.Tracks[winner], _store.Tracks[loser]));
        _store.Locked(() => { foreach (var m in Models(s)) m.ApplyDuel(w, l, s.Mood); });
    }

    public async Task<RunRecord> FinishAsync(string id, IReadOnlyDictionary<int, string> genreNames, CancellationToken ct)
    {
        var s = Get(id);
        s.Run.Playlist = Settings(s).Algorithm == "classic"
            ? await _builder.BuildAsync(s.Run, Models(s), Settings(s), genreNames, ct)
            : await _builder.BuildAsync(s.Run, Models(s), Settings(s), genreNames, ct, TasteModels(s), _taste.ItemOf);
        s.Run.FinishedAt = DateTimeOffset.UtcNow;
        if (Match(s) is { } m)
            _store.Locked(() =>
            {
                var key = Convergence.PairKey(s.ProfileIds[0], s.ProfileIds[1]);
                var hist = _store.Pairs.TryGetValue(key, out var h) ? h : _store.Pairs[key] = new();
                hist.Add(new PairPoint(s.Run.Id, DateTimeOffset.UtcNow, m.Compatibility, m.BothLiked, m.Samples));
            });
        _store.Locked(() => _store.Runs.Add(s.Run));
        Diag?.Event("finish", new
        {
            run = s.Run.Id, served = s.Served.Count, votes = s.Run.Votes.Count, lost = s.Lost.Count,
            match = Match(s) is { } mm ? new { mm.Compatibility, mm.BothLiked, mm.Samples } : null,
            playlist = s.Run.Playlist.Select(p => new { key = p.Track.Key, p.Track.Title, p.Track.Artist, score = Math.Round(p.Score, 3), why = p.Why }),
        });
        // Judged once: the clip has done its job, unless it hooked someone and another listener hasn't heard it yet.
        var crowdKeep = CrowdKeep().ToHashSet();
        foreach (var k in s.Run.Votes.Select(v => v.TrackKey).Distinct().Where(k => !crowdKeep.Contains(k))) _cache.Remove(k);
        _store.SaveAll();
        _sessions.TryRemove(id, out _);
        _done[id] = (s.Run.Id, s.JoinCode);
        _prefetcher.Kick();                            // restock for next time while the user listens
        return s.Run;
    }
}
