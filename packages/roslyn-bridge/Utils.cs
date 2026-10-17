using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;

namespace CodeGraph.RoslynBridge;

internal static class Utils
{
    public static string[] Discover(string path)
    {
        var full = Path.GetFullPath(path);

        if (File.Exists(full))
        {
            if (full.EndsWith(".sln", StringComparison.OrdinalIgnoreCase)
                || full.EndsWith(".csproj", StringComparison.OrdinalIgnoreCase))
                return new[] { full };
            throw new InvalidOperationException("Open a directory, .sln, or .csproj.");
        }

        if (!Directory.Exists(full))
            throw new InvalidOperationException($"Path does not exist: {full}");

        var projects = new List<string>();
        var enumerationOptions = new EnumerationOptions
        {
            RecurseSubdirectories = true,
            IgnoreInaccessible = true,
            AttributesToSkip = FileAttributes.Hidden | FileAttributes.System | FileAttributes.Temporary | FileAttributes.Device
        };
        var omittedDirs = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { ".git", "bin", "obj" };

        foreach (var file in Directory.EnumerateFiles(full, "*.*", enumerationOptions))
        {
            if (omittedDirs.Contains(Path.GetFileName(file))) continue;
            if (file.EndsWith(".sln", StringComparison.OrdinalIgnoreCase)) return new[] { file };
            if (file.EndsWith(".csproj", StringComparison.OrdinalIgnoreCase)) projects.Add(file);
        }

        if (projects.Count == 0) throw new InvalidOperationException("No .sln or .csproj found.");
        return projects.OrderBy(p => p).ToArray();
    }

    public static bool SamePath(string? a, string b) => a is not null && string.Equals(Path.GetFullPath(a), Path.GetFullPath(b), OperatingSystem.IsWindows() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal);
}