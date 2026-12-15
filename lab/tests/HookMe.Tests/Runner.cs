using System.Net;
using System.Reflection;
using System.Text;

namespace HookMe.Tests;

// Minimal test runner: the build machine had no NuGet access, so no xUnit. Methods marked [Test]
// (sync or async) run in isolation; exit code = number of failures. `dotnet run --project tests/HookMe.Tests`.
[AttributeUsage(AttributeTargets.Method)] sealed class TestAttribute : Attribute { }

sealed class AssertFailed(string m) : Exception(m) { }

static class Assert
{
    public static void True(bool c, string msg = "expected true") { if (!c) throw new AssertFailed(msg); }
    public static void False(bool c, string msg = "expected false") => True(!c, msg);
    public static void Equal<T>(T expected, T actual, string? msg = null)
    { if (!EqualityComparer<T>.Default.Equals(expected, actual)) throw new AssertFailed($"{msg} expected <{expected}> got <{actual}>"); }
    public static void Near(double expected, double actual, double tol, string? msg = null)
    { if (Math.Abs(expected - actual) > tol) throw new AssertFailed($"{msg} expected {expected}±{tol} got {actual}"); }
    public static async Task<T> Throws<T>(Func<Task> f) where T : Exception
    {
        try { await f(); } catch (T e) { return e; }
        throw new AssertFailed($"expected {typeof(T).Name}");
    }
}

/// <summary>Answers HTTP requests from a function, records what was asked.</summary>
sealed class FakeHttp(Func<HttpRequestMessage, HttpResponseMessage> respond) : HttpMessageHandler
{
    public List<string> Requests { get; } = new();
    protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage r, CancellationToken ct)
    {
        lock (Requests) Requests.Add($"{r.Method} {r.RequestUri}");
        return Task.FromResult(respond(r));
    }
    public static HttpResponseMessage Json(string body, HttpStatusCode code = HttpStatusCode.OK) =>
        new(code) { Content = new StringContent(body, Encoding.UTF8, "application/json") };
    public static HttpResponseMessage Bytes(byte[] b, string type)
    {
        var r = new HttpResponseMessage(HttpStatusCode.OK) { Content = new ByteArrayContent(b) };
        r.Content.Headers.ContentType = new(type);
        return r;
    }
}

static class Tmp
{
    public static string Dir()
    {
        var d = Path.Combine(Path.GetTempPath(), "hookme-test-" + Guid.NewGuid().ToString("n")[..8]);
        Directory.CreateDirectory(d);
        return d;
    }
}

static class Program
{
    /// <summary>--diag accepts the exported zip, an unzipped folder, or a single trace file.</summary>
    static IEnumerable<string> DiagInput(string path)
    {
        if (Directory.Exists(path))
            return Directory.GetFiles(path, "trace-*.jsonl", SearchOption.AllDirectories).OrderBy(f => f).SelectMany(File.ReadAllLines).ToList();
        if (path.EndsWith(".zip", StringComparison.OrdinalIgnoreCase))
        {
            using var zip = System.IO.Compression.ZipFile.OpenRead(path);
            return zip.Entries.Where(e => e.FullName.StartsWith("logs/trace-")).OrderBy(e => e.FullName)
                .SelectMany(e => new StreamReader(e.Open()).ReadToEnd().Split('\n')).ToList();
        }
        return File.ReadAllLines(path);
    }

    static async Task<int> Main(string[] args)
    {
        if (args.Length > 0 && args[0] == "--tune") { Tune.Run(); return 0; }
        if (args.Length > 1 && args[0] == "--fixtures") { Fixtures.Write(args[1]); return 0; }
        if (args.Length > 1 && args[0] == "--diag") { Console.Write(DiagReport.Build(DiagInput(args[1]))); return 0; }
        if (args.Length > 0 && args[0] == "--sim")
        {
            int n = args.Length > 1 ? int.Parse(args[1]) : 30;
            Console.WriteLine(Simulator.Report(listeners: n, pairs: Math.Max(6, n * 2 / 3)));
            return 0;
        }
        var tests = typeof(Program).Assembly.GetTypes()
            .SelectMany(t => t.GetMethods(BindingFlags.Public | BindingFlags.Static).Where(m => m.GetCustomAttribute<TestAttribute>() != null))
            .Where(m => args.Length == 0 || args.Any(a => $"{m.DeclaringType!.Name}.{m.Name}".Contains(a, StringComparison.OrdinalIgnoreCase)))
            .OrderBy(m => m.DeclaringType!.Name).ThenBy(m => m.Name).ToList();
        int fail = 0;
        foreach (var m in tests)
        {
            var name = $"{m.DeclaringType!.Name}.{m.Name}";
            try
            {
                var r = m.Invoke(null, null);
                if (r is Task t) await t;
                Console.WriteLine($"  pass  {name}");
            }
            catch (Exception e)
            {
                fail++;
                var inner = e is TargetInvocationException { InnerException: { } ie } ? ie : e;
                Console.WriteLine($"  FAIL  {name}: {inner.GetType().Name}: {inner.Message}");
            }
        }
        Console.WriteLine($"{tests.Count - fail}/{tests.Count} passed");
        return fail;
    }
}
