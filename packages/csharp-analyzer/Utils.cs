using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;

namespace UnKnotCode.CSharpAnalyzer;

internal static class Utils
{
    public static string[] Discover(string path)
    {
        var full = Path.GetFullPath(path);
        if (File.Exists(full))
        {
            if (full.EndsWith(".sln", StringComparison.OrdinalIgnoreCase) || full.EndsWith(".csproj", StringComparison.OrdinalIgnoreCase)) return new[] { full };
            throw new InvalidOperationException("Open a directory, .sln, or .csproj.");
        }
        if (!Directory.Exists(full)) throw new InvalidOperationException($"Path does not exist: {full}");
        var projects = new List<string>();
        foreach (var file in Walk(full))
        {
            if (file.EndsWith(".sln", StringComparison.OrdinalIgnoreCase)) return new[] { file };
            if (file.EndsWith(".csproj", StringComparison.OrdinalIgnoreCase)) projects.Add(file);
        }
        if (projects.Count == 0) throw new InvalidOperationException("No .sln or .csproj found.");
        return projects.OrderBy(p => p).ToArray();
    }
    private static IEnumerable<string> Walk(string dir)
    {
        var children = new List<string>();
        foreach (var entry in Directory.EnumerateFileSystemEntries(dir))
        {
            var attributes = File.GetAttributes(entry);
            if ((attributes & FileAttributes.Directory) == 0)
            {
                yield return entry;
                continue;
            }
            if (new[] { ".git", "bin", "obj" }.Contains(Path.GetFileName(entry), StringComparer.OrdinalIgnoreCase)) continue;
            if ((attributes & FileAttributes.ReparsePoint) != 0) continue;
            children.Add(entry);
        }
        foreach (var child in children)
            foreach (var file in Walk(child)) yield return file;
    }

    public static bool SamePath(string? a, string b) => a is not null && string.Equals(Path.GetFullPath(a), Path.GetFullPath(b), OperatingSystem.IsWindows() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal);
}