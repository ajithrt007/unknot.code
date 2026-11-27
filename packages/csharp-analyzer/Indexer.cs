using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp.Syntax;
using Microsoft.CodeAnalysis.Text;
using UnKnotCode.CSharpAnalyzer.Analysis;
using UnKnotCode.CSharpAnalyzer.Models;

namespace UnKnotCode.CSharpAnalyzer;

internal static class Indexer
{
    public static async Task<(int nodes, int edges)> Run(WorkerRequest request, ProtocolWriter output, CancellationToken token)
    {
        var inputs = Utils.Discover(request.root_path);
        var loaded = await WorkspaceLoader.LoadWithRestore(inputs, request, output, token);
        using var workspace = loaded.workspace;
        var solution = loaded.solution;
        var projects = solution.Projects.Where(p => p.Language == LanguageNames.CSharp).ToList();
        var dependencyGraph = solution.GetProjectDependencyGraph();
        var affected = GetAffectedProjects(solution, projects, request, token);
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
            await output.Warning(request, warning);
        await output.Send(ResponseType.IndexStarted, requestId: request.request_id, projectId: request.project_id,
            affectedScopes: affected.Where(scopes.ContainsKey).Select(id => scopes[id]).ToArray(),
            allScopes: scopes.Values.ToArray(),
            watchRoots: projects.Select(p => Path.GetDirectoryName(p.FilePath!)!)
                .Concat(projects.SelectMany(p => p.Documents).Where(d => !string.IsNullOrEmpty(d.FilePath)).Select(d => Path.GetDirectoryName(d.FilePath!)!))
                .Distinct().ToArray());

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
                        id = nodeId, name = dto.name, arguments = dto.arguments, signature = dto.signature, display_name = dto.display_name,
                        fully_qualified_name = dto.fully_qualified_name, containing_type = dto.containing_type,
                        file_path = dto.file_path, location = dto.location, source_text = member.ToString(),
                        editor_metadata = EditorSemantics.Build(root, member.Span, model, method => Resolve(method, id), token),
                        execution_flow = ExecutionFlowBuilder.Build(member, model, method => Resolve(method, id), token),
                    });
                }

                if (TopLevelSpan(root) is { } span && compilation.GetEntryPoint(token) is { } entry)
                {
                    var dto = MethodRenderer.ToMethodDto(entry, EntryPointId(scopes[id]), tree.FilePath, Location.Create(tree, span));
                    fileNodes.Add(new IndexedNode
                    {
                        id = dto.id, kind = "entry_point", name = "Main", arguments = dto.arguments, signature = "Main" + dto.signature[entry.Name.Length..], display_name = "Program.Main (top-level)",
                        fully_qualified_name = entry.ContainingType.ToDisplayString() + ".Main (top-level)",
                        containing_type = entry.ContainingType.ToDisplayString(), file_path = dto.file_path,
                        location = dto.location, source_text = (await tree.GetTextAsync(token)).ToString(span),
                        editor_metadata = EditorSemantics.Build(root, span, model, method => Resolve(method, id), token),
                        execution_flow = ExecutionFlowBuilder.Build(root, model, method => Resolve(method, id), token),
                    });
                }
                nodes += fileNodes.Count;

                if (fileNodes.Count > 0) await output.Batch(request, ResponseType.NodeBatch, scopes[id], fileNodes);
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
            await output.Batch(request, ResponseType.EdgeBatch, scopes[id], emitted.Select(e => new { e.source, e.target, e.kind }));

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
                await output.Batch(request, ResponseType.EdgeBatch, scopes[id], fileEdges.Select(e => new { e.source, e.target, e.kind }));
            }
        }
        token.ThrowIfCancellationRequested();
        return (nodes, edges);
    }

    private static HashSet<ProjectId> GetAffectedProjects(Solution solution, IEnumerable<Project> projects, WorkerRequest request, CancellationToken token)
    {
        var dependencyGraph = solution.GetProjectDependencyGraph();
        var affected = new HashSet<ProjectId>();

        token.ThrowIfCancellationRequested();

        if (!request.full_index)
        {
            foreach (var project in projects)
                if (project.Documents.Any(d => request.changed_paths.Any(f => Utils.SamePath(d.FilePath, f))))
                {
                    affected.Add(project.Id);
                    affected.UnionWith(dependencyGraph.GetProjectsThatTransitivelyDependOnThisProject(project.Id));
                }
        }
        // Unknown paths mean ownership may have changed; rebuild conservatively.
        if (request.full_index || affected.Count == 0) affected.UnionWith(projects.Select(p => p.Id));
        return affected;
    }

    private static string EntryPointId(string scope) => "csharp:" + scope + ":entry-point";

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
        Path.GetRelativePath(root, project.FilePath!).Replace('\\', '/') + ":" + WorkspaceLoader.FirstFramework(project.FilePath!) + ":Debug:AnyCPU";

}
