using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Reflection.Metadata;
using System.Reflection.PortableExecutable;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.MSBuild;
using UnKnotCode.CSharpAnalyzer.Analysis;
using UnKnotCode.CSharpAnalyzer.Models;

namespace UnKnotCode.CSharpAnalyzer;

internal static class WorkspaceLoader
{
    private sealed class RestoreRequiredException : Exception
    {
        public RestoreRequiredException(string message, Exception inner) : base(message, inner) { }
    }

    // Match diagnostic codes rather than localized message text or ordinary C# errors.
    private static bool RequiresRestore(string message) =>
        Regex.IsMatch(message, @"\bNETSDK(?:1004|1005|1047|1064)\b", RegexOptions.CultureInvariant);

    public static async Task<(MSBuildWorkspace workspace, Solution solution, IReadOnlyList<DependencyWarning> warnings)> LoadWithRestore(
        string[] inputs, WorkerRequest request, ProtocolWriter output, CancellationToken token)
    {
        try
        {
            return await LoadWorkspace(inputs, request, output, token);
        }
        catch (RestoreRequiredException ex)
        {
            token.ThrowIfCancellationRequested();
            await output.Send(ResponseType.Progress, requestId: request.request_id, projectId: request.project_id,
                stage: "restore", detail: "Dependency loading failed; restoring packages before retrying: " + ex.Message);
            foreach (var input in inputs)
            {
                token.ThrowIfCancellationRequested();
                await Restore(input, request, output, token);
            }
        }
        // A fresh workspace prevents failed-load state from leaking into the retry.
        return await LoadWorkspace(inputs, request, output, token);
    }

    private static async Task<(MSBuildWorkspace workspace, Solution solution, IReadOnlyList<DependencyWarning> warnings)> LoadWorkspace(
        string[] inputs, WorkerRequest request, ProtocolWriter output, CancellationToken token)
    {
        var workspace = MSBuildWorkspace.Create(new Dictionary<string, string>
        {
            ["Configuration"] = "Debug", ["Platform"] = "AnyCPU"
        });
        workspace.LoadMetadataForReferencedProjects = false;
        var diagnostics = new List<WorkspaceDiagnostic>();
        void WorkspaceFailed(WorkspaceDiagnostic diagnostic)
        {
            lock (diagnostics) diagnostics.Add(diagnostic);
        }
        string[] DependencyFailures()
        {
            lock (diagnostics)
                return diagnostics.Where(d => RequiresRestore(d.Message)).Select(d => d.Message).ToArray();
        }
#if NET10_0_OR_GREATER
        using var registration = workspace.RegisterWorkspaceFailedHandler(e => WorkspaceFailed(e.Diagnostic));
#else
        EventHandler<WorkspaceDiagnosticEventArgs> handler = (_, e) => WorkspaceFailed(e.Diagnostic);
        workspace.WorkspaceFailed += handler;
#endif
        try
        {
            foreach (var input in inputs)
            {
                token.ThrowIfCancellationRequested();
                await output.Send(ResponseType.Progress, requestId: request.request_id, projectId: request.project_id,
                    stage: "load", detail: $"Loading {input}");
                if (input.EndsWith(".sln", StringComparison.OrdinalIgnoreCase))
                    await workspace.OpenSolutionAsync(input, cancellationToken: token);
                else if (!workspace.CurrentSolution.Projects.Any(p => Utils.SamePath(p.FilePath, input)))
                    await workspace.OpenProjectAsync(input, cancellationToken: token);
            }
            token.ThrowIfCancellationRequested();
            var solution = SelectFirstFrameworks(workspace.CurrentSolution);
            var warnings = new List<DependencyWarning>();
            foreach (var file in solution.Projects.Where(p => p.Language == LanguageNames.CSharp)
                .Select(p => p.FilePath).OfType<string>().Distinct())
            {
                token.ThrowIfCancellationRequested();
                warnings.AddRange(await ValidateRestoreAssets(file, token));
            }
            if (!solution.Projects.Any(p => p.Language == LanguageNames.CSharp))
                throw new InvalidOperationException("No C# projects could be loaded.");
            string[] failures;
            lock (diagnostics)
                failures = diagnostics.Where(d => (d.Kind == WorkspaceDiagnosticKind.Failure || RequiresRestore(d.Message))
                    && !DependencyWarnings.Matches(d, warnings)).Select(d => d.Message).Distinct().ToArray();
            if (failures.Length > 0) throw new InvalidOperationException(string.Join("\n", failures));
            return (workspace, solution, warnings.Distinct().ToArray());
        }
        catch (Exception ex) when (ex is not OperationCanceledException && !token.IsCancellationRequested
            && (RequiresRestore(ex.ToString()) || DependencyFailures().Length > 0))
        {
            var message = string.Join("\n", DependencyFailures().Append(ex.Message).Distinct());
            workspace.Dispose();
            throw new RestoreRequiredException(message, ex);
        }
        catch
        {
            workspace.Dispose();
            throw;
        }
#if !NET10_0_OR_GREATER
        finally
        {
            workspace.WorkspaceFailed -= handler;
        }
#endif
    }

    // Design-time loading can succeed without reporting missing NuGet assets.
    private static async Task<IReadOnlyList<DependencyWarning>> ValidateRestoreAssets(string file, CancellationToken token)
    {
        using var collection = new Microsoft.Build.Evaluation.ProjectCollection();
        var project = collection.LoadProject(file,
            new Dictionary<string, string> { ["Configuration"] = "Debug", ["Platform"] = "AnyCPU" }, null);
        var frameworks = project.GetPropertyValue("TargetFrameworks");
        if (!string.IsNullOrWhiteSpace(frameworks))
        {
            project.SetGlobalProperty("TargetFramework", frameworks.Split(';')[0].Trim());
            project.ReevaluateIfNecessary();
        }
        var framework = project.GetPropertyValue("TargetFramework");
        var assets = project.GetPropertyValue("ProjectAssetsFile");
        // Legacy projects without restore assets retain their existing load behavior.
        if (string.IsNullOrWhiteSpace(assets)) return Array.Empty<DependencyWarning>();
        assets = Path.GetFullPath(assets, Path.GetDirectoryName(file)!);
        if (!File.Exists(assets))
        {
            await EnsureRestoreSdkSupportsTarget(file, project, token);
            throw new InvalidOperationException($"NETSDK1004: Restore assets not found: {assets}");
        }
        using var stream = File.OpenRead(assets);
        using var document = await JsonDocument.ParseAsync(stream, cancellationToken: token);
        if (!string.IsNullOrWhiteSpace(framework) && document.RootElement.TryGetProperty("targets", out var targets)
            && !targets.EnumerateObject().Any(t => t.Name == framework || t.Name.StartsWith(framework + "/", StringComparison.Ordinal)))
        {
            await EnsureRestoreSdkSupportsTarget(file, project, token);
            throw new InvalidOperationException($"NETSDK1005: Restore assets have no target for {framework}: {assets}");
        }
        if (document.RootElement.TryGetProperty("libraries", out var libraries)
            && document.RootElement.TryGetProperty("packageFolders", out var folders))
        {
            foreach (var library in libraries.EnumerateObject())
            {
                token.ThrowIfCancellationRequested();
                if (!library.Value.TryGetProperty("type", out var type) || type.GetString() != "package"
                    || !library.Value.TryGetProperty("path", out var packagePath)) continue;
                var relative = packagePath.GetString();
                if (relative is not null && !folders.EnumerateObject().Any(folder =>
                    Directory.Exists(Path.Combine(Path.GetFullPath(folder.Name, Path.GetDirectoryName(file)!), relative))))
                    throw new InvalidOperationException($"NETSDK1064: Package not found: {library.Name}");
            }
        }
        // A package folder alone is insufficient: its actual compilation assets must still exist.
        if (document.RootElement.TryGetProperty("targets", out var compileTargets)
            && document.RootElement.TryGetProperty("libraries", out var packageLibraries)
            && document.RootElement.TryGetProperty("packageFolders", out var packageFolders))
        {
            var target = compileTargets.EnumerateObject().FirstOrDefault(t => t.Name == framework);
            if (target.Value.ValueKind == JsonValueKind.Object)
                foreach (var library in target.Value.EnumerateObject())
                {
                    token.ThrowIfCancellationRequested();
                    if (!library.Value.TryGetProperty("type", out var type) || type.GetString() != "package"
                        || !library.Value.TryGetProperty("compile", out var compile)
                        || !packageLibraries.TryGetProperty(library.Name, out var metadata)
                        || !metadata.TryGetProperty("path", out var packagePath)) continue;
                    foreach (var asset in compile.EnumerateObject())
                    {
                        if (asset.Name.EndsWith("/_._", StringComparison.Ordinal) || asset.Name == "_._") continue;
                        var assetFile = packageFolders.EnumerateObject().Select(folder => Path.Combine(
                            Path.GetFullPath(folder.Name, Path.GetDirectoryName(file)!), packagePath.GetString()!, asset.Name)).FirstOrDefault(File.Exists);
                        if (assetFile is null)
                            throw new InvalidOperationException($"NETSDK1064: Compilation asset not found: {library.Name}/{asset.Name}");
                        // Check the file itself; Roslyn can retain an older metadata image across requests.
                        try
                        {
                            using var image = new PEReader(File.OpenRead(assetFile), PEStreamOptions.PrefetchMetadata);
                            // NuGet compile groups can contain native PE files alongside
                            // managed assemblies (for example MySQL's comerr64.dll).
                            // MSBuild filters these out when resolving references.
                            if (image.HasMetadata) _ = image.GetMetadataReader();
                        }
                        catch (BadImageFormatException ex)
                        {
                            throw new InvalidOperationException($"Compilation metadata could not be loaded: {assetFile}", ex);
                        }
                    }
                }
        }
        return DependencyWarnings.Read(document.RootElement, project, file);
    }

    private static async Task EnsureRestoreSdkSupportsTarget(string file,
        Microsoft.Build.Evaluation.Project project, CancellationToken token)
    {
        if (project.GetPropertyValue("TargetFrameworkIdentifier") != ".NETCoreApp"
            || !Version.TryParse(project.GetPropertyValue("TargetFrameworkVersion").TrimStart('v'), out var target)) return;
        var start = DotnetStartInfo(file);
        start.ArgumentList.Add("--version");
        using var process = Process.Start(start) ?? throw new InvalidOperationException("Could not locate a .NET SDK.");
        using var registration = token.Register(() => { try { process.Kill(entireProcessTree: true); } catch { } });
        var stdout = process.StandardOutput.ReadToEndAsync(token);
        var stderr = process.StandardError.ReadToEndAsync(token);
        await Task.WhenAll(stdout, stderr, process.WaitForExitAsync(token));
        token.ThrowIfCancellationRequested();
        if (process.ExitCode != 0) throw new InvalidOperationException("Could not select the project's .NET SDK: " + await stderr);
        var sdkVersion = (await stdout).Trim().Split('-')[0];
        if (Version.TryParse(sdkVersion, out var sdk) && target > new Version(sdk.Major, sdk.Minor))
            throw new InvalidOperationException($"Target framework {project.GetPropertyValue("TargetFramework")} is not supported by SDK {sdkVersion}.");
    }

    public static string FirstFramework(string file)
    {
        using var collection = new Microsoft.Build.Evaluation.ProjectCollection();
        var evaluated = collection.LoadProject(file, new Dictionary<string, string> { ["Configuration"] = "Debug", ["Platform"] = "AnyCPU" }, null);
        var frameworks = evaluated.GetPropertyValue("TargetFrameworks");
        return (string.IsNullOrWhiteSpace(frameworks) ? evaluated.GetPropertyValue("TargetFramework") : frameworks.Split(';')[0]).Trim();
    }
    private static Solution SelectFirstFrameworks(Solution solution)
    {
        var replacements = new Dictionary<ProjectId, ProjectId>();
        foreach (var group in solution.Projects.Where(p => p.Language == LanguageNames.CSharp).GroupBy(p => p.FilePath, OperatingSystem.IsWindows() ? StringComparer.OrdinalIgnoreCase : StringComparer.Ordinal))
        {
            var variants = group.ToList();
            if (variants.Count < 2) continue;
            var framework = FirstFramework(group.Key!);
            var selected = variants.FirstOrDefault(p => p.Name.EndsWith($"({framework})", StringComparison.Ordinal)
                || (p.OutputFilePath ?? "").Split(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar).Contains(framework));
            if (selected is null) throw new InvalidOperationException($"Could not select the first target framework {framework} for {group.Key}");
            foreach (var variant in variants) if (variant.Id != selected.Id) replacements[variant.Id] = selected.Id;
        }
        // Keep references pointing at the chosen variant when removing other TFMs.
        foreach (var project in solution.Projects.ToArray())
        {
            if (replacements.ContainsKey(project.Id)) continue;
            var refs = project.ProjectReferences.Select(r => replacements.TryGetValue(r.ProjectId, out var id)
                ? new ProjectReference(id, r.Aliases, r.EmbedInteropTypes) : r).Distinct();
            solution = solution.WithProjectReferences(project.Id, refs);
        }
        foreach (var id in replacements.Keys) solution = solution.RemoveProject(id);
        return solution;
    }
    private static ProcessStartInfo DotnetStartInfo(string input)
    {
        var start = new ProcessStartInfo("dotnet") { WorkingDirectory = Path.GetDirectoryName(input)!, RedirectStandardOutput = true, RedirectStandardError = true, UseShellExecute = false, CreateNoWindow = true };
        // MSBuildLocator configures this worker's SDK. Restore must instead let
        // dotnet/global.json select the target project's SDK independently.
        foreach (var variable in new[] { "MSBUILD_EXE_PATH", "MSBuildExtensionsPath", "MSBuildSDKsPath" })
            start.Environment.Remove(variable);
        return start;
    }

    private static async Task Restore(string input, WorkerRequest request, ProtocolWriter output, CancellationToken token)
    {
        var start = DotnetStartInfo(input);
        start.ArgumentList.Add("restore"); start.ArgumentList.Add(input); start.ArgumentList.Add("--verbosity"); start.ArgumentList.Add("minimal");
        using var process = Process.Start(start) ?? throw new InvalidOperationException("Could not start dotnet restore. Install a .NET SDK.");
        using var registration = token.Register(() => { try { process.Kill(entireProcessTree: true); } catch { } });
        var recentLines = new Queue<string>();
        async Task Drain(StreamReader reader)
        {
            while (await reader.ReadLineAsync(token) is { } line)
            {
                lock (recentLines)
                {
                    recentLines.Enqueue(line.Length > 2000 ? line[..2000] : line);
                    if (recentLines.Count > 12) recentLines.Dequeue();
                }
                await output.Send(ResponseType.Progress, requestId: request.request_id, projectId: request.project_id, stage: "restore", detail: line);
            }
        }
        await Task.WhenAll(Drain(process.StandardOutput), Drain(process.StandardError), process.WaitForExitAsync(token));
        if (process.ExitCode != 0)
        {
            var detail = string.Join("\n", recentLines);
            throw new InvalidOperationException($"dotnet restore failed for {input} (exit code {process.ExitCode})." +
                (detail.Length > 0 ? "\n" + detail : " Check SDK/global.json, package feeds, and network access."));
        }
    }
}
