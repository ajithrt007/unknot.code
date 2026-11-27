using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.Json;
using Project = Microsoft.Build.Evaluation.Project;
using Microsoft.CodeAnalysis;

namespace UnKnotCode.CSharpAnalyzer.Analysis;

internal sealed record DependencyWarning(string code, string message, string file_path);

internal static class DependencyWarnings
{
    public static IReadOnlyList<DependencyWarning> Read(JsonElement assets, Project project, string file)
    {
        var warnings = new List<DependencyWarning>();
        if (!assets.TryGetProperty("logs", out var logs)) return warnings;
        foreach (var log in logs.EnumerateArray())
        {
            var code = log.TryGetProperty("code", out var c) ? c.GetString() ?? "" : "";
            var level = log.TryGetProperty("level", out var l) ? l.GetString() : null;
            var message = log.TryGetProperty("message", out var m) ? m.GetString() ?? "" : "";
            if (level == "Error") throw new InvalidOperationException($"{code}: {message}");
            // Only NuGet's structured vulnerability warnings qualify, never arbitrary MSBuild messages.
            if (level != "Warning" || code is not ("NU1901" or "NU1902" or "NU1903" or "NU1904") || message.Length == 0) continue;
            bool Includes(string property) => project.GetPropertyValue(property).Split(new[] { ';', ',', ' ' }, StringSplitOptions.RemoveEmptyEntries)
                .Any(value => value.Equals(code, StringComparison.OrdinalIgnoreCase));
            var elevated = project.GetPropertyValue("TreatWarningsAsErrors").Equals("true", StringComparison.OrdinalIgnoreCase)
                || Includes("WarningsAsErrors") || Includes("MSBuildWarningsAsErrors");
            if (elevated && !Includes("WarningsNotAsErrors") && !Includes("MSBuildWarningsNotAsErrors")) continue;
            warnings.Add(new(code, message, file));
        }
        return warnings.Distinct().ToArray();
    }

    public static bool Matches(WorkspaceDiagnostic diagnostic, IEnumerable<DependencyWarning> warnings)
    {
        // Roslyn drops warning codes and severity in this wrapper. Match the exact project and restore message.
        var actual = diagnostic.Message.Replace("\r\n", "\n").Trim();
        return warnings.Any(warning => actual == $"Msbuild failed when processing the file '{warning.file_path}' with message: {warning.message}".Replace("\r\n", "\n").Trim());
    }
}
