using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Reflection.Metadata;
using System.Reflection.PortableExecutable;
using System.Linq;
using System.Threading;
using System.Text.RegularExpressions;
using System.Text.Json;
using System.Threading.Tasks;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp.Syntax;
using Microsoft.CodeAnalysis.MSBuild;
using Microsoft.CodeAnalysis.Text;
using CodeGraph.RoslynBridge.Analysis;
using CodeGraph.RoslynBridge.Models;

namespace CodeGraph.RoslynBridge;

internal static class Indexer
{
    public static async Task<(int nodes, int edges)> Run(WorkerRequest request, ProtocolWriter output, CancellationToken token)
    {
        var inputs = Discover(request.root_path);
        var loaded = await LoadWithRestore(inputs, request, output, token);
        using var workspace = loaded.workspace;
        var solution = loaded.solution;
        var projects = solution.Projects.Where(p => p.Language == LanguageNames.CSharp).ToList();
        var dependencyGraph = solution.GetProjectDependencyGraph();
        var affected = new HashSet<ProjectId>();
        if (!request.full_index)
        {
            foreach (var project in projects)
                if (project.Documents.Any(d => request.changed_paths.Any(f => SamePath(d.FilePath, f))))
                {
                    affected.Add(project.Id);
                    affected.UnionWith(dependencyGraph.GetProjectsThatTransitivelyDependOnThisProject(project.Id));
                }
        }
        // Unknown paths mean ownership may have changed; rebuild conservatively.
        if (request.full_index || affected.Count == 0) affected.UnionWith(projects.Select(p => p.Id));
        var baseDir = Directory.Exists(request.root_path) ? Path.GetFullPath(request.root_path) : Path.GetDirectoryName(Path.GetFullPath(request.root_path))!;
        var scopes = projects.ToDictionary(p => p.Id, p => Scope(p, baseDir));
        var catalog = new Dictionary<string, List<(ProjectId project, string id)>>();
        var compilations = new Dictionary<ProjectId, Compilation>();
        var types = new List<RuntimeConnections.TypeDeclaration>();
        var nodeProjects = new Dictionary<string, ProjectId>();
        var dependencies = projects.ToDictionary(p => p.Id, p => dependencyGraph.GetProjectsThatThisProjectTransitivelyDependsOn(p.Id).ToHashSet());
        bool Visible(ProjectId from, ProjectId target) => from == target || dependencies[from].Contains(target);
        void Register(IMethodSymbol symbol, ProjectId project, string nodeId)
        {
            var key = SymbolKey(symbol);
            if (!catalog.TryGetValue(key, out var declarations)) catalog[key] = declarations = new();
            if (!declarations.Any(d => d.project == project && d.id == nodeId)) declarations.Add((project, nodeId));
            nodeProjects[nodeId] = project;
        }
        string? Resolve(IMethodSymbol symbol, ProjectId from)
        {
            if (!catalog.TryGetValue(SymbolKey(symbol), out var declarations)) return null;
            var candidates = declarations.Where(d => Visible(from, d.project)).ToList();
            var local = candidates.Where(d => d.project == from).ToList();
            if (SymbolEqualityComparer.Default.Equals(symbol.ContainingAssembly, compilations[from].Assembly) && local.Count == 1) candidates = local;
            return candidates.Count == 1 ? candidates[0].id : null;
        }
        var nodes = 0;
        var edges = 0;
        // First register all declarations, including unmodified scopes, so references
        // from another compilation resolve to the declaration's stable identity.
        foreach (var id in dependencyGraph.GetTopologicallySortedProjects(token))
        {
            var project = solution.GetProject(id);
            if (project is null || !scopes.ContainsKey(id)) continue;
            var compilation = await project.GetCompilationAsync(token) ?? throw new InvalidOperationException($"No compilation for {project.Name}");
            // Keep ordinary code edits analyzable, but never publish a graph with broken metadata references.
            if (compilation.GetSpecialType(SpecialType.System_Object).TypeKind == TypeKind.Error)
                throw new InvalidOperationException($"Framework references could not be loaded for {project.Name}.");
            foreach (var reference in compilation.References)
                if (compilation.GetAssemblyOrModuleSymbol(reference) is null)
                    throw new InvalidOperationException($"Metadata reference could not be loaded for {project.Name}: {reference.Display}");
            compilations[id] = compilation;
            var seenTypes = new HashSet<ISymbol>(SymbolEqualityComparer.Default);
            foreach (var tree in compilation.SyntaxTrees)
            {
                token.ThrowIfCancellationRequested();
                var model = compilation.GetSemanticModel(tree);
                var root = await tree.GetRootAsync(token);
                foreach (var declaration in root.DescendantNodes().OfType<BaseTypeDeclarationSyntax>())
                    if (model.GetDeclaredSymbol(declaration, token) is INamedTypeSymbol type && seenTypes.Add(type))
                        types.Add(new(id, type));
                foreach (var member in root.DescendantNodes().OfType<BaseMethodDeclarationSyntax>())
                {
                    if (model.GetDeclaredSymbol(member, token) is not IMethodSymbol symbol || symbol.IsImplicitlyDeclared) continue;
                    Register(symbol, id, "csharp:" + scopes[id] + ":" + Signature(symbol));
                }
                if (TopLevelSpan(root) is not null && compilation.GetEntryPoint(token) is { } entry)
                    Register(entry, id, EntryPointId(scopes[id]));
            }
        }
        var runtime = new RuntimeConnections(types, compilations.Select(c => (c.Key, c.Value)), Resolve, Visible, token);
        // Runtime links can point backwards through project references (a contract
        // to its implementation). An edit can remove/replace such a link, so refresh
        // all scopes when these dependencies exist; restore only when dependency loading requires it.
        if (!request.full_index && runtime.HasConnections) affected.UnionWith(projects.Select(p => p.Id));
        foreach (var warning in loaded.warnings)
            await output.Send(new { version = 1, type = "warning", request.request_id, request.project_id, warning.code, warning.message, warning.file_path });
        await output.Send(new
        {
            version = 1, type = "index_started", request.request_id, request.project_id,
            affected_scopes = affected.Where(scopes.ContainsKey).Select(id => scopes[id]).ToArray(),
            all_scopes = scopes.Values.ToArray(),
            watch_roots = projects.Select(p => Path.GetDirectoryName(p.FilePath!)!)
                .Concat(projects.SelectMany(p => p.Documents).Where(d => !string.IsNullOrEmpty(d.FilePath)).Select(d => Path.GetDirectoryName(d.FilePath!)!))
                .Distinct().ToArray()
        });
        foreach (var project in projects.Where(p => affected.Contains(p.Id)))
        {
            var id = project.Id;
            var compilation = compilations[id];
            foreach (var tree in compilation.SyntaxTrees)
            {
                token.ThrowIfCancellationRequested();
                var model = compilation.GetSemanticModel(tree);
                var root = await tree.GetRootAsync(token);
                var fileNodes = new List<IndexedNode>();
                foreach (var member in root.DescendantNodes().OfType<BaseMethodDeclarationSyntax>())
                {
                    if (model.GetDeclaredSymbol(member, token) is not IMethodSymbol symbol || symbol.IsImplicitlyDeclared) continue;
                    var nodeId = "csharp:" + scopes[id] + ":" + Signature(symbol);
                    var dto = MethodRenderer.ToMethodDto(symbol, nodeId, tree.FilePath, Location.Create(tree, member.Span));
                    fileNodes.Add(new IndexedNode
                    {
                        id = nodeId, name = dto.name, arguments = dto.arguments, display_name = dto.display_name,
                        fully_qualified_name = dto.fully_qualified_name, containing_type = dto.containing_type,
                        file_path = dto.file_path, location = dto.location, source_text = member.ToString(),
                        execution_flow = ExecutionFlowBuilder.Build(member, model, method => Resolve(method, id), token),
                    });
                }
                if (TopLevelSpan(root) is { } span && compilation.GetEntryPoint(token) is { } entry)
                {
                    var dto = MethodRenderer.ToMethodDto(entry, EntryPointId(scopes[id]), tree.FilePath, Location.Create(tree, span));
                    fileNodes.Add(new IndexedNode
                    {
                        id = dto.id, kind = "entry_point", name = "Main", arguments = dto.arguments, display_name = "Program.Main (top-level)",
                        fully_qualified_name = entry.ContainingType.ToDisplayString() + ".Main (top-level)",
                        containing_type = entry.ContainingType.ToDisplayString(), file_path = dto.file_path,
                        location = dto.location, source_text = (await tree.GetTextAsync(token)).ToString(span),
                        execution_flow = ExecutionFlowBuilder.Build(root, model, method => Resolve(method, id), token),
                    });
                }
                nodes += fileNodes.Count;
                if (fileNodes.Count > 0) await output.Batch(request, "node_batch", scopes[id], fileNodes);
            }
        }
        foreach (var id in dependencyGraph.GetTopologicallySortedProjects(token))
        {
            var project = solution.GetProject(id);
            if (project is null || !affected.Contains(id) || !scopes.ContainsKey(id)) continue;
            var compilation = compilations[id];
            var emitted = new HashSet<(string source, string target, string kind)>();
            foreach (var (source, targets) in runtime.Implementations.Where(pair => nodeProjects[pair.Key] == id))
                foreach (var target in targets) emitted.Add((source, target, "implements"));
            edges += emitted.Count;
            await output.Batch(request, "edge_batch", scopes[id], emitted.Select(e => new { e.source, e.target, e.kind }));
            foreach (var tree in compilation.SyntaxTrees)
            {
                token.ThrowIfCancellationRequested();
                var model = compilation.GetSemanticModel(tree);
                var root = await tree.GetRootAsync(token);
                var fileEdges = new HashSet<(string source, string target, string kind)>();
                foreach (var call in root.DescendantNodes().Where(n => n is InvocationExpressionSyntax or ObjectCreationExpressionSyntax or ImplicitObjectCreationExpressionSyntax))
                {
                    var ancestor = call.FirstAncestorOrSelf<BaseMethodDeclarationSyntax>();
                    var sourceId = ancestor is not null && model.GetDeclaredSymbol(ancestor, token) is IMethodSymbol source
                        ? Resolve(source, id)
                        : call.Ancestors().Any(a => a is GlobalStatementSyntax) ? EntryPointId(scopes[id]) : null;
                    if (sourceId is null) continue;
                    if (model.GetSymbolInfo(call, token).Symbol is IMethodSymbol target && !target.IsImplicitlyDeclared
                        && Resolve(target, id) is { } targetId) fileEdges.Add((sourceId, targetId, "calls"));
                    if (call is InvocationExpressionSyntax invocation)
                        foreach (var handler in runtime.DispatchTargets(invocation, model, id)) fileEdges.Add((sourceId, handler, "dispatches"));
                }
                fileEdges.ExceptWith(emitted);
                emitted.UnionWith(fileEdges);
                edges += fileEdges.Count;
                await output.Batch(request, "edge_batch", scopes[id], fileEdges.Select(e => new { e.source, e.target, e.kind }));
            }
        }
        token.ThrowIfCancellationRequested();
        return (nodes, edges);
    }

    private static string EntryPointId(string scope) => "csharp:" + scope + ":entry-point";
    private sealed class RestoreRequiredException : Exception
    {
        public RestoreRequiredException(string message, Exception inner) : base(message, inner) { }
    }

    // Match diagnostic codes rather than localized message text or ordinary C# errors.
    private static bool RequiresRestore(string message) =>
        Regex.IsMatch(message, @"\bNETSDK(?:1004|1005|1047|1064)\b", RegexOptions.CultureInvariant);

    private static async Task<(MSBuildWorkspace workspace, Solution solution, IReadOnlyList<DependencyWarning> warnings)> LoadWithRestore(
        string[] inputs, WorkerRequest request, ProtocolWriter output, CancellationToken token)
    {
        try
        {
            return await LoadWorkspace(inputs, request, output, token);
        }
        catch (RestoreRequiredException ex)
        {
            token.ThrowIfCancellationRequested();
            await output.Send(new { version = 1, type = "progress", request.request_id, request.project_id,
                stage = "restore", detail = "Dependency loading failed; restoring packages before retrying: " + ex.Message });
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
                await output.Send(new { version = 1, type = "progress", request.request_id, request.project_id,
                    stage = "load", detail = $"Loading {input}" });
                if (input.EndsWith(".sln", StringComparison.OrdinalIgnoreCase))
                    await workspace.OpenSolutionAsync(input, cancellationToken: token);
                else if (!workspace.CurrentSolution.Projects.Any(p => SamePath(p.FilePath, input)))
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
                            if (!image.HasMetadata) throw new BadImageFormatException("Missing managed metadata.");
                            _ = image.GetMetadataReader();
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

    private static TextSpan? TopLevelSpan(SyntaxNode root)
    {
        if (root is not CompilationUnitSyntax unit) return null;
        var statements = unit.Members.OfType<GlobalStatementSyntax>().ToList();
        return statements.Count == 0 ? null : TextSpan.FromBounds(statements[0].SpanStart, statements[^1].Span.End);
    }

    private static string Signature(IMethodSymbol symbol) =>
        (symbol.ReducedFrom ?? symbol).OriginalDefinition.GetDocumentationCommentId()
        ?? symbol.OriginalDefinition.ToDisplayString(SymbolDisplayFormat.CSharpErrorMessageFormat);
    private static string SymbolKey(IMethodSymbol symbol) => symbol.ContainingAssembly.Identity.ToString() + ":" + Signature(symbol);
    private static string Scope(Microsoft.CodeAnalysis.Project project, string root) =>
        Path.GetRelativePath(root, project.FilePath!).Replace('\\', '/') + ":" + FirstFramework(project.FilePath!) + ":Debug:AnyCPU";
    private static bool SamePath(string? a, string b) => a is not null && string.Equals(Path.GetFullPath(a), Path.GetFullPath(b), OperatingSystem.IsWindows() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal);

    private static string[] Discover(string path)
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
    // MSBuild evaluates imported/conditional properties, not just raw csproj XML.
    private static string FirstFramework(string file)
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
        async Task Drain(StreamReader reader)
        {
            while (await reader.ReadLineAsync(token) is { } line)
                await output.Send(new { version = 1, type = "progress", request.request_id, request.project_id, stage = "restore", detail = line });
        }
        await Task.WhenAll(Drain(process.StandardOutput), Drain(process.StandardError), process.WaitForExitAsync(token));
        if (process.ExitCode != 0) throw new InvalidOperationException($"dotnet restore failed for {input}. Check SDK/global.json, package feeds, and network access.");
    }
}
