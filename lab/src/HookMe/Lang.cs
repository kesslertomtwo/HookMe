using System.Text;

namespace HookMe;

/// <summary>
/// Guesses a song's language from its title and album text. No catalog publishes lyric language,
/// so this is a heuristic: strong on titles with real words or a non-Latin script, silent ("?")
/// on one-word or invented titles. Codes: en es pt fr de it ko ja zh hi ar ru th he, or "?".
/// </summary>
public static class Lang
{
    public const string Unknown = "?";

    public static readonly (string code, string name)[] Known =
    {
        ("en", "English"), ("es", "Spanish"), ("pt", "Portuguese"), ("fr", "French"), ("de", "German"), ("it", "Italian"),
        ("ko", "Korean"), ("ja", "Japanese"), ("zh", "Chinese"), ("hi", "Hindi"), ("ar", "Arabic"), ("ru", "Russian"),
    };

    static readonly Dictionary<string, string> Lists = new()
    {
        ["en"] = "the you i i'm im my your love and of to in it is are we all on for be don't dont can't cant won't wont night heart girl boy like what when time never forever with this that just feel want need know got gonna wanna baby yeah tonight down up out over back way life world dance little stay go let",
        ["es"] = "el los las del que y con por para una sin yo lo se es más mas qué que cómo como quiero noche vida bailar mujer corazón corazon amor contigo nada todo siempre otra vez hoy dime solo sólo ella pero cuando donde dónde mis tus nos muy bien mal tengo eres estoy esta está te mi un la de en tu no me sé verano ti",
        ["pt"] = "não nao você voce eu meu minha coração coracao saudade com pra do da um uma ela ele mais seu sua tudo nada quando onde agora também vai sou está te mi de tu no me",
        ["fr"] = "le les des du je et est pas mon ma toi moi avec pour dans qui suis c'est nous vous une la de en tu sur ce ne plus",
        ["de"] = "der die das und ich du nicht mein dein mit ist ein eine sie wir auf für fur zu es liebe herz nacht",
        ["it"] = "il che non sono mio mia con per una amore cuore della ti voglio sei la di un mi notte",
    };

    // word -> languages it belongs to; a shared word ("la", "de") counts fractionally for each.
    static readonly Dictionary<string, string[]> WordLangs = Lists
        .SelectMany(kv => kv.Value.Split(' ', StringSplitOptions.RemoveEmptyEntries).Select(w => (w, kv.Key)))
        .GroupBy(x => x.w).ToDictionary(g => g.Key, g => g.Select(x => x.Key).Distinct().ToArray());

    public static string Detect(string? title, string? album = null)
    {
        var text = Clean($"{title} {album}");
        if (text.Length == 0) return Unknown;

        if (Script(text) is { } script) return script;

        var score = new Dictionary<string, double>();
        void Add(string l, double v) => score[l] = score.GetValueOrDefault(l) + v;
        foreach (var ch in text)
        {
            switch (ch)
            {
                case 'ñ' or '¿' or '¡': Add("es", 2); break;
                case 'ã' or 'õ': Add("pt", 2); break;
                case 'ç': Add("pt", 1); Add("fr", 1); break;
                case 'ß' or 'ä' or 'ö': Add("de", 2); break;
                case 'ü': Add("de", 1); break;
                case 'è' or 'ê' or 'â' or 'î' or 'ô' or 'œ' or 'ù': Add("fr", 1); break;
                case 'à': Add("fr", 0.5); Add("it", 0.5); break;
                case 'ì' or 'ò': Add("it", 1); break;
                case 'á' or 'í' or 'ó' or 'ú': Add("es", 0.6); Add("pt", 0.4); break;
                case 'é': Add("es", 0.4); Add("pt", 0.3); Add("fr", 0.3); break;
            }
        }
        foreach (var w in text.Split(Separators, StringSplitOptions.RemoveEmptyEntries))
            if (WordLangs.TryGetValue(w, out var langs))
                foreach (var l in langs) Add(l, 1.0 / langs.Length);

        if (score.Count == 0) return Unknown;
        var ranked = score.OrderByDescending(kv => kv.Value).ToList();
        double best = ranked[0].Value, second = ranked.Count > 1 ? ranked[1].Value : 0;
        return best >= 1 && best >= 1.5 * second ? ranked[0].Key : Unknown;
    }

    static readonly char[] Separators = { ' ', ',', '.', '!', '?', '(', ')', '[', ']', '-', '/', '"', ':', ';', '&', '¿', '¡' };

    /// <summary>Lowercase; drop featured-artist credits and version tags, which say nothing about the lyrics.</summary>
    static string Clean(string s)
    {
        s = s.ToLowerInvariant().Replace('’', '\'');
        foreach (var cut in new[] { "(feat", "feat.", " ft.", "(with ", "[feat" })
        {
            int i;
            while ((i = s.IndexOf(cut, StringComparison.Ordinal)) >= 0)
            {
                int end = s.IndexOfAny(new[] { ')', ']' }, i);
                s = end < 0 ? s[..i] : s[..i] + s[(end + 1)..];
            }
        }
        return s.Trim();
    }

    static string? Script(string text)
    {
        var counts = new Dictionary<string, int>();
        bool kana = false;
        foreach (var r in text.EnumerateRunes())
        {
            int c = r.Value;
            string? l = c switch
            {
                >= 0xAC00 and <= 0xD7AF or >= 0x1100 and <= 0x11FF or >= 0x3130 and <= 0x318F => "ko",
                >= 0x3040 and <= 0x30FF => "ja",
                >= 0x4E00 and <= 0x9FFF => "zh",
                >= 0x0900 and <= 0x097F => "hi",
                >= 0x0600 and <= 0x06FF => "ar",
                >= 0x0400 and <= 0x04FF => "ru",
                >= 0x0E00 and <= 0x0E7F => "th",
                >= 0x0590 and <= 0x05FF => "he",
                _ => null,
            };
            if (l == "ja") kana = true;
            if (l != null) counts[l] = counts.GetValueOrDefault(l) + 1;
        }
        if (counts.Count == 0) return null;
        if (kana) return "ja";                       // Japanese mixes kanji (CJK) with kana
        return counts.MaxBy(kv => kv.Value).Key;
    }

    /// <summary>Settings check: no languages chosen = everything allowed.</summary>
    public static bool Allowed(Track t, Settings s)
    {
        if (s.Languages.Count == 0) return true;
        var l = t.Language;
        return l == Unknown ? s.AllowUnknownLanguage : s.Languages.Contains(l);
    }
}
