namespace HookMe;

/// <summary>
/// Layout of the 28-number sound fingerprint the browser computes for each preview (see window.js describeClip).
/// Bump Version when the computation changes: stored fingerprints of other versions are ignored and recomputed.
/// </summary>
public static class AudioDescriptor
{
    public const int Version = 1;
    public const int Length = 28;
    // 0–11 MFCC 1–12 means (timbre), 12–15 MFCC 1–4 std (timbre movement)
    public const int Tempo = 16, Energy = 17, DynamicRange = 18, Centroid = 19, CentroidStd = 20, Flatness = 21,
                     Rolloff = 22, LowRatio = 23, HighRatio = 24, OnsetRate = 25, Mode = 26, ChromaEntropy = 27;

    public static bool Valid(float[]? v) => v is { Length: Length } && v.All(float.IsFinite);
}
