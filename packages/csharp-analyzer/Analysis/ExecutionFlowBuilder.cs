using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp.Syntax;
using Microsoft.CodeAnalysis.FlowAnalysis;
using Microsoft.CodeAnalysis.Operations;
using UnKnotCode.CSharpAnalyzer.Models;

namespace UnKnotCode.CSharpAnalyzer.Analysis;

// CFG owns evaluation order. Syntax supplies source text, never inferred control edges.
internal static class ExecutionFlowBuilder
{
    public static ExecutionFlow Build(SyntaxNode declaration, SemanticModel model,
        Func<IMethodSymbol, string?> resolve, CancellationToken token)
    {
        var roots = declaration is CompilationUnitSyntax unit
            ? unit.Members.OfType<GlobalStatementSyntax>().Cast<SyntaxNode>() : new[] { declaration };
        var bodyNodes = roots.SelectMany(root => root.DescendantNodesAndSelf(n => n == root
            || n is not (AnonymousFunctionExpressionSyntax or LocalFunctionStatementSyntax))).ToList();
        if (declaration is BaseMethodDeclarationSyntax method && method.Body is null && method.ExpressionBody is null)
            return Unavailable("empty", "No executable body.");
        var unsupported = bodyNodes.FirstOrDefault(n => n is LockStatementSyntax
            or FixedStatementSyntax or GotoStatementSyntax or YieldStatementSyntax);
        if (unsupported is not null)
        {
            var construct = unsupported switch
            {
                LockStatementSyntax => "lock", FixedStatementSyntax => "fixed", GotoStatementSyntax => "goto", _ => "yield",
            };
            return Unavailable("unsupported", $"Execution flow for {construct} is not supported yet.");
        }
        if (model.GetDiagnostics(declaration.Span, token).Any(d => d.Severity == DiagnosticSeverity.Error))
            return Unavailable("unsupported", "Fix compilation errors in this method to see its execution flow.");
        try
        {
            var cfg = ControlFlowGraph.Create(declaration, model, token);
            if (cfg is null) return Unavailable("unsupported", "Roslyn could not construct execution flow for this declaration.");
            var flow = Project(cfg, resolve, bodyNodes.OfType<TryStatementSyntax>().ToList(), model.Compilation, token);
            var incomingBranches = flow.edges.ToLookup(edge => edge.target);
            var outgoingBranches = flow.edges.ToLookup(edge => edge.source);
            foreach (var loop in bodyNodes.Where(n => n is WhileStatementSyntax or DoStatementSyntax or ForStatementSyntax or CommonForEachStatementSyntax))
            {
                var location = Location(loop);
                bool Contains(SourceLocationDto inner) => inner.file_path == location.file_path
                    && (inner.start_line > location.start_line || inner.start_line == location.start_line && inner.start_column >= location.start_column)
                    && (inner.end_line < location.end_line || inner.end_line == location.end_line && inner.end_column <= location.end_column);
                var members = flow.nodes.Where(n => n.location is { } source && Contains(source)).Select(n => n.id).ToHashSet();
                // Empty compiler joins have no syntax. Include joins internal to the loop;
                // leave outside continuations for the graph's normal grouping pass.
                var changed = true;
                while (changed)
                {
                    changed = false;
                    foreach (var node in flow.nodes.Where(n => n.location is null && (n.kind is "merge" or "return") && !members.Contains(n.id)))
                    {
                        var incoming = incomingBranches[node.id];
                        var outgoing = outgoingBranches[node.id];
                        if (incoming.Any() && incoming.All(e => members.Contains(e.source))
                            && (node.kind == "return" || outgoing.Any() && outgoing.All(e => members.Contains(e.target))))
                            changed |= members.Add(node.id);
                    }
                }
                if (members.Count > 0)
                {
                    var id = $"loop:{loop.SpanStart}";
                    flow.loops.Add(new() { id = id, code = loop.ToString(), location = location, node_ids = members.ToList() });
                    flow.regions.Add(new() { id = id, kind = "loop", label = LoopLabel(loop), location = location, node_ids = members.ToList() });
                }
            }
            void Region(SyntaxNode syntax, string kind, string label)
            {
                var location = Location(syntax);
                var members = flow.nodes.Where(n => n.location is { } source && Contains(location, source)).Select(n => n.id).ToHashSet();
                var changed = true;
                while (changed)
                {
                    changed = false;
                    foreach (var node in flow.nodes.Where(n => n.location is null && n.kind == "merge" && !members.Contains(n.id)))
                        if (incomingBranches[node.id].Any() && incomingBranches[node.id].All(e => members.Contains(e.source))
                            && outgoingBranches[node.id].Any() && outgoingBranches[node.id].All(e => members.Contains(e.target)))
                            changed |= members.Add(node.id);
                }
                flow.regions.Add(new() { id = $"region:{kind}:{syntax.SpanStart}", kind = kind, label = label, location = location, node_ids = members.ToList() });
            }
            foreach (var statement in bodyNodes.OfType<TryStatementSyntax>())
            {
                Region(statement, "try_catch", statement.Finally is null ? "Try / catch" : statement.Catches.Count == 0 ? "Try / finally" : "Try / catch / finally");
                Region(statement.Block, "try", "Try");
                foreach (var clause in statement.Catches)
                    Region(clause, "catch", "Catch" + (clause.Declaration is null ? "" : " " + clause.Declaration) + (clause.Filter is null ? "" : " " + clause.Filter));
                if (statement.Finally is { } finallyClause) Region(finallyClause, "finally", "Finally");
            }
            if (bodyNodes.Any(n => n is AwaitExpressionSyntax || n is ForEachStatementSyntax loop && loop.AwaitKeyword.RawKind != 0))
                flow.message = "Await is shown in source order; asynchronous scheduling is not represented.";
            if (flow.nodes.Count > 1500 || System.Text.Json.JsonSerializer.SerializeToUtf8Bytes(flow).Length > 384 * 1024)
                return Unavailable("unsupported", "This method’s execution flow is too large to display. Split it into smaller methods.");
            return flow;
        }
        catch (ArgumentException)
        {
            return Unavailable("unsupported", "Roslyn could not construct execution flow for this declaration.");
        }
        catch (InvalidOperationException)
        {
            return Unavailable("unsupported", "Roslyn could not construct execution flow for this declaration.");
        }
    }

    private static ExecutionFlow Unavailable(string status, string message) => new() { status = status, message = message };

    // IDs are local to this method's graph; source call targets retain their global IDs.
    private static ExecutionFlow Project(ControlFlowGraph cfg,
        Func<IMethodSymbol, string?> resolve, List<TryStatementSyntax> tryStatements, Compilation compilation, CancellationToken token)
    {
        var flow = new ExecutionFlow();
        var captures = new Dictionary<CaptureId, IOperation?>();
        foreach (var operation in cfg.Blocks.SelectMany(b => b.Operations).SelectMany(Operations))
            if (operation is IFlowCaptureOperation capture)
                captures[capture.Id] = captures.ContainsKey(capture.Id) ? null : capture.Value;

        string Text(IOperation operation, int depth = 0)
        {
            if (depth > 20) return operation.Syntax.ToString();
            string Child(IOperation child) => Text(child, depth + 1);
            return operation switch
            {
                IFlowCaptureOperation capture => Child(capture.Value),
                IFlowCaptureReferenceOperation reference when captures.TryGetValue(reference.Id, out var value) => value switch
                {
                    null => "branch result",
                    IInvocationOperation invocation when invocation.TargetMethod.Name is "GetEnumerator" or "GetAsyncEnumerator" => $"enumerator for {invocation.Instance?.Syntax}",
                    IInvocationOperation or IObjectCreationOperation => $"result of ({value.Syntax})",
                    _ => Child(value),
                },
                ILiteralOperation literal when literal.IsImplicit => literal.ConstantValue.Value switch
                {
                    null => "null", bool boolean => boolean ? "true" : "false",
                    _ => Convert.ToString(literal.ConstantValue.Value, System.Globalization.CultureInfo.InvariantCulture) ?? "null",
                },
                ILocalReferenceOperation local => local.Local.Name,
                IParameterReferenceOperation parameter => parameter.Parameter.Name,
                IInstanceReferenceOperation instance when instance.IsImplicit => "this",
                IConversionOperation conversion when conversion.IsImplicit => Child(conversion.Operand),
                IExpressionStatementOperation statement => Child(statement.Operation) + ";",
                IInvocationOperation invocation => (invocation.Instance is null ? invocation.TargetMethod.ContainingType.Name + "." : Child(invocation.Instance) + ".")
                    + invocation.TargetMethod.Name + "(" + string.Join(", ", invocation.Arguments.Select(a => Child(a.Value))) + ")",
                IPropertyReferenceOperation property when property.IsImplicit => (property.Instance is null ? "" : Child(property.Instance) + ".") + property.Property.Name,
                IIsPatternOperation pattern => $"{Child(pattern.Value)} is {pattern.Pattern.Syntax}",
                IIsNullOperation check => $"{Child(check.Operand)} is null",
                IBinaryOperation binary when Operator(binary.OperatorKind) is { } op => $"({Child(binary.LeftOperand)} {op} {Child(binary.RightOperand)})",
                IUnaryOperation unary when unary.OperatorKind == UnaryOperatorKind.Not => $"!({Child(unary.Operand)})",
                ISimpleAssignmentOperation assignment => $"{Child(assignment.Target)} = {Child(assignment.Value)}",
                _ => operation.Syntax.ToString().Trim(),
            };
        }

        var blocks = cfg.Blocks.Where(b => b.IsReachable || b.Kind == BasicBlockKind.Exit
            || EnclosingRegions(b.EnclosingRegion).Any(r => r.Kind is ControlFlowRegionKind.Catch or ControlFlowRegionKind.Filter or ControlFlowRegionKind.Finally)).ToList();
        var regions = Regions(cfg.Root).ToList();
        var catchSyntax = new Dictionary<ControlFlowRegion, CatchClauseSyntax>();
        var trySyntax = new Dictionary<ControlFlowRegion, TryStatementSyntax>();
        var assigned = new HashSet<TryStatementSyntax>();
        foreach (var region in regions.Where(r => r.Kind == ControlFlowRegionKind.TryAndCatch))
        {
            var sources = cfg.Blocks.Where(b => b.Ordinal >= region.FirstBlockOrdinal && b.Ordinal <= region.LastBlockOrdinal)
                .SelectMany(b => b.Operations.Concat(b.BranchValue is { } branch ? new[] { branch } : Array.Empty<IOperation>())).Select(o => o.Syntax.Span).ToList();
            var statement = tryStatements.Where(s => !assigned.Contains(s) && s.Catches.Count == region.NestedRegions.Length - 1)
                .OrderBy(s => sources.All(span => s.Span.Contains(span)) ? 0 : 1).ThenBy(s => s.Span.Length).FirstOrDefault();
            if (statement is null) continue;
            assigned.Add(statement);
            trySyntax[region.NestedRegions[0]] = statement;
            for (var i = 1; i < region.NestedRegions.Length; i++)
            {
                var handler = region.NestedRegions[i];
                catchSyntax[handler] = statement.Catches[i - 1];
                foreach (var child in Regions(handler)) catchSyntax[child] = statement.Catches[i - 1];
            }
        }
        var origins = new Dictionary<string, (BasicBlock block, IOperation? operation)>();
        var first = new Dictionary<int, string>();
        var last = new Dictionary<int, string>();
        var partsByBlock = new Dictionary<int, List<FlowNode>>();
        foreach (var block in blocks)
        {
            token.ThrowIfCancellationRequested();
            var parts = new List<FlowNode>();
            void Add(string kind, string label, IOperation? operation = null)
            {
                var node = new FlowNode
                {
                    id = $"flow:{block.Ordinal}:{parts.Count}", kind = kind, label = label,
                    location = operation is null ? null : Location(operation.Syntax),
                };
                if (operation is null && kind == "merge")
                {
                    for (var region = block.EnclosingRegion; region is not null; region = region.EnclosingRegion)
                    {
                        if (catchSyntax.TryGetValue(region, out var clause)) { node.location = Location(clause); node.label = "Empty block"; break; }
                        if (trySyntax.TryGetValue(region, out var statement)) { node.location = Location(statement.Block); node.label = "Empty block"; break; }
                    }
                }
                if (operation is not null)
                    foreach (var call in Operations(operation))
                    {
                        var symbol = call switch
                        {
                            IInvocationOperation invocation => invocation.TargetMethod,
                            IObjectCreationOperation creation => creation.Constructor,
                            _ => null,
                        };
                        if (symbol is not null && resolve(symbol) is { } target && !node.calls.Any(c => c.target_id == target))
                            node.calls.Add(new() { label = symbol.Name, target_id = target });
                    }
                parts.Add(node);
                origins[node.id] = (block, operation);
            }
            if (block.Kind == BasicBlockKind.Entry) Add("entry", "Entry");
            else if (block.Kind == BasicBlockKind.Exit) Add("exit", "Exit");
            else
            {
                foreach (var operation in block.Operations)
                {
                    // Roslyn may capture a selector or receiver; display the evaluated expression,
                    // not the encompassing switch/conditional syntax associated with the capture.
                    var shown = operation is IFlowCaptureOperation capture ? capture.Value : operation;
                    var hasCall = Operations(shown).Any(o => o is IInvocationOperation or IObjectCreationOperation);
                    var text = Text(shown);
                    if (operation is IFlowCaptureOperation captured)
                        text = (captures[captured.Id] is null ? "branch result = " : "Evaluate ") + text;
                    Add(hasCall ? "call" : "statements", text, shown);
                }
                var semantics = block.FallThroughSuccessor?.Semantics;
                if (block.BranchValue is { } branch)
                {
                    if (block.ConditionKind != ControlFlowConditionKind.None) Add(DecisionKind(branch), Text(branch), branch);
                    else if (semantics is ControlFlowBranchSemantics.Throw or ControlFlowBranchSemantics.Rethrow)
                        Add("throw", "throw " + Text(branch), branch);
                    else Add("return", "return " + Text(branch), branch);
                }
                else if (semantics == ControlFlowBranchSemantics.Return) Add("return", "return");
                else if (semantics is ControlFlowBranchSemantics.Throw or ControlFlowBranchSemantics.Rethrow) Add("throw", "throw");
                if (parts.Count == 0) Add("merge", "Continue");
            }
            first[block.Ordinal] = parts[0].id;
            last[block.Ordinal] = parts[^1].id;
            partsByBlock[block.Ordinal] = parts;
            flow.nodes.AddRange(parts);
            for (var i = 1; i < parts.Count; i++) Edge(parts[i - 1].id, parts[i].id, "", "next");
        }

        void Edge(string source, string target, string label, string kind) => flow.edges.Add(new()
        {
            id = $"edge:{flow.edges.Count}", source = source, target = target, label = label, kind = kind,
        });
        (string label, string kind) BranchLabel(BasicBlock block, bool conditional)
        {
            if (block.ConditionKind == ControlFlowConditionKind.None || block.BranchValue is null) return ("", "next");
            var outcome = conditional == (block.ConditionKind == ControlFlowConditionKind.WhenTrue);
            var label = outcome ? "true" : "false";
            return (label, label);
        }

        // Roslyn represents foreach and using disposal in finally regions, with no ordinary
        // successor from their end. Clone cleanup for each continuation to preserve break,
        // return and nested-loop destinations without creating impossible crossovers.
        var cleanupCache = new Dictionary<(ControlFlowRegion region, string continuation), string>();
        string ThroughCleanupRegions(IEnumerable<ControlFlowRegion> finallyRegions, string continuation)
        {
            foreach (var region in finallyRegions.Reverse())
            {
                if (cleanupCache.TryGetValue((region, continuation), out var cached)) { continuation = cached; continue; }
                var cleanup = blocks.Where(b => b.Ordinal >= region.FirstBlockOrdinal && b.Ordinal <= region.LastBlockOrdinal).ToList();
                if (cleanup.Count == 0) continue;
                var nextContinuation = continuation;
                var suffix = $":cleanup:{flow.edges.Count}:{flow.nodes.Count}";
                string Clone(string id) => id + suffix;
                foreach (var block in cleanup)
                {
                    var parts = partsByBlock[block.Ordinal];
                    foreach (var part in parts)
                    {
                        flow.nodes.Add(new() { id = Clone(part.id), kind = part.kind, label = part.label, location = part.location, calls = part.calls });
                        origins[Clone(part.id)] = origins[part.id];
                    }
                    for (var i = 1; i < parts.Count; i++) Edge(Clone(parts[i - 1].id), Clone(parts[i].id), "", "next");
                    void CleanupEdge(ControlFlowBranch? next, bool conditional)
                    {
                        if (next is null || next.Semantics is ControlFlowBranchSemantics.Throw or ControlFlowBranchSemantics.Rethrow) return;
                        var (label, kind) = BranchLabel(block, conditional);
                        var target = next.Destination is { } dest && dest.Ordinal >= region.FirstBlockOrdinal && dest.Ordinal <= region.LastBlockOrdinal
                            ? Clone(first[dest.Ordinal]) : continuation;
                        if (!next.FinallyRegions.IsEmpty) target = ThroughCleanupRegions(next.FinallyRegions, target);
                        Edge(Clone(last[block.Ordinal]), target, label, kind);
                    }
                    CleanupEdge(block.FallThroughSuccessor, false);
                    CleanupEdge(block.ConditionalSuccessor, true);
                }
                continuation = Clone(first[cleanup[0].Ordinal]);
                cleanupCache[(region, nextContinuation)] = continuation;
            }
            return continuation;
        }

        bool InFinally(BasicBlock block)
        {
            for (var region = block.EnclosingRegion; region is not null; region = region.EnclosingRegion)
                if (region.Kind == ControlFlowRegionKind.Finally) return true;
            return false;
        }
        foreach (var block in blocks.Where(b => !InFinally(b)))
        {
            void Connect(ControlFlowBranch? branch, bool conditional)
            {
                if (branch?.Destination is not { } destination || !first.TryGetValue(destination.Ordinal, out var target)) return;
                target = ThroughCleanupRegions(branch.FinallyRegions, target);
                var (label, kind) = BranchLabel(block, conditional);
                Edge(last[block.Ordinal], target, label, kind);
            }
            Connect(block.FallThroughSuccessor, false);
            Connect(block.ConditionalSuccessor, true);
        }
        var originalCleanup = blocks.Where(InFinally).SelectMany(b => partsByBlock[b.Ordinal]).Select(n => n.id).ToHashSet();
        flow.nodes.RemoveAll(node => originalCleanup.Contains(node.id));
        flow.edges.RemoveAll(edge => originalCleanup.Contains(edge.source) || originalCleanup.Contains(edge.target));

        string Unhandled()
        {
            var id = "unhandled-exception";
            if (!flow.nodes.Any(n => n.id == id)) flow.nodes.Add(new() { id = id, kind = "exit", label = "Unhandled exception" });
            return id;
        }
        bool Catches(ITypeSymbol? handler, ITypeSymbol? thrown)
        {
            if (handler is null || thrown is null) return true;
            for (var type = thrown as INamedTypeSymbol; type is not null; type = type.BaseType)
                if (SymbolEqualityComparer.Default.Equals(type, handler)) return true;
            return false;
        }
        bool CatchAll(ITypeSymbol? type) => type is null || type.ToDisplayString() is "System.Exception" or "object";
        void RouteException(string source, BasicBlock block, ITypeSymbol? thrown, ControlFlowRegion? skipHandler = null, string? outcome = null, ControlFlowRegion? startAt = null)
        {
            var cleanup = new List<ControlFlowRegion>();
            for (var region = startAt ?? block.EnclosingRegion; region is not null; region = region.EnclosingRegion)
            {
                if (region.Kind != ControlFlowRegionKind.Try) continue;
                var parent = region.EnclosingRegion;
                if (parent?.Kind == ControlFlowRegionKind.TryAndFinally) cleanup.Add(parent.NestedRegions[1]);
                if (parent?.Kind != ControlFlowRegionKind.TryAndCatch) continue;
                var handlers = parent.NestedRegions.Skip(1).ToList();
                var skipIndex = skipHandler is null ? -1 : handlers.IndexOf(skipHandler);
                for (var i = skipIndex + 1; i < handlers.Count; i++)
                {
                    var handler = handlers[i];
                    if (!Catches(handler.ExceptionType, thrown)) continue;
                    var target = ThroughCleanupRegions(cleanup, first[handler.FirstBlockOrdinal]);
                    var label = outcome ?? (handler.ExceptionType is null ? "catch" : "catch " + handler.ExceptionType.ToDisplayString(SymbolDisplayFormat.MinimallyQualifiedFormat));
                    Edge(source, target, label, outcome ?? "exception");
                    if (handler.Kind != ControlFlowRegionKind.FilterAndHandler && (thrown is not null || CatchAll(handler.ExceptionType))) return;
                    // A filter's false path resumes the handler search; do not bypass it
                    // for this exception type. Unknown exception types may skip its type.
                    if (handler.Kind == ControlFlowRegionKind.FilterAndHandler && thrown is not null) return;
                }
                skipHandler = null;
            }
            Edge(source, ThroughCleanupRegions(cleanup, Unhandled()), outcome ?? "unhandled exception", outcome ?? "exception");
        }

        // CFG has no explicit successors for handler dispatch. Add conservative exceptional
        // transfers, respecting nesting, typed explicit throws, filters, and finally cleanup.
        var hasExceptionScopes = regions.Any(r => r.Kind is ControlFlowRegionKind.TryAndCatch or ControlFlowRegionKind.TryAndFinally);
        for (var index = 0; index < flow.nodes.Count; index++)
        {
            token.ThrowIfCancellationRequested();
            var node = flow.nodes[index];
            if (!origins.TryGetValue(node.id, out var origin)) continue;
            var block = origin.block;
            if (node.kind == "throw")
            {
                var value = origin.operation;
                while (value is IConversionOperation conversion) value = conversion.Operand;
                var thrown = value is IObjectCreationOperation ? value.Type
                    : value?.ConstantValue is { HasValue: true, Value: null } ? compilation.GetTypeByMetadataName("System.NullReferenceException") : null;
                RouteException(node.id, block, thrown);
            }
            else if (hasExceptionScopes
                && origin.operation is { } operation && Operations(operation).Any(MayThrow)
                && EnclosingRegions(block.EnclosingRegion).Any(r => r.Kind is ControlFlowRegionKind.Try or ControlFlowRegionKind.Catch or ControlFlowRegionKind.Finally)) RouteException(node.id, block, null);

            if ((node.id == last.GetValueOrDefault(block.Ordinal) || node.id.StartsWith(last.GetValueOrDefault(block.Ordinal) + ":cleanup:", StringComparison.Ordinal)) && block.FallThroughSuccessor is { Destination: null, Semantics: ControlFlowBranchSemantics.StructuredExceptionHandling }
                && block.ConditionKind != ControlFlowConditionKind.None)
            {
                var filter = block.EnclosingRegion;
                while (filter is not null && filter.Kind != ControlFlowRegionKind.Filter) filter = filter.EnclosingRegion;
                if (filter?.EnclosingRegion is { Kind: ControlFlowRegionKind.FilterAndHandler } handler)
                {
                    // Start search at this protected try so following handlers are considered.
                    var protectedBlock = cfg.Blocks[handler.EnclosingRegion!.NestedRegions[0].FirstBlockOrdinal];
                    RouteException(node.id, protectedBlock, null, handler,
                        block.ConditionKind == ControlFlowConditionKind.WhenTrue ? "false" : "true", handler.EnclosingRegion.NestedRegions[0]);
                }
            }
        }
        return flow;
    }

    private static bool MayThrow(IOperation operation) => operation is IInvocationOperation or IObjectCreationOperation
        or IPropertyReferenceOperation or IArrayElementReferenceOperation or IAwaitOperation or IDynamicInvocationOperation
        || operation is IBinaryOperation binary && (binary.IsChecked || binary.OperatorKind is BinaryOperatorKind.Divide or BinaryOperatorKind.Remainder)
        || operation is IConversionOperation conversion && (!conversion.IsImplicit || conversion.IsChecked);

    private static IEnumerable<ControlFlowRegion> Regions(ControlFlowRegion root)
    {
        yield return root;
        foreach (var child in root.NestedRegions)
            foreach (var region in Regions(child)) yield return region;
    }

    private static bool Contains(SourceLocationDto outer, SourceLocationDto inner) => inner.file_path == outer.file_path
        && (inner.start_line > outer.start_line || inner.start_line == outer.start_line && inner.start_column >= outer.start_column)
        && (inner.end_line < outer.end_line || inner.end_line == outer.end_line && inner.end_column <= outer.end_column);

    private static IEnumerable<ControlFlowRegion> EnclosingRegions(ControlFlowRegion? region)
    {
        for (; region is not null; region = region.EnclosingRegion) yield return region;
    }

    private static string LoopLabel(SyntaxNode syntax) => syntax switch
    {
        WhileStatementSyntax statement => $"while ({statement.Condition})",
        DoStatementSyntax statement => $"do / while ({statement.Condition})",
        ForEachStatementSyntax statement => $"foreach ({statement.Type} {statement.Identifier} in {statement.Expression})",
        ForStatementSyntax statement => statement.ToString()[..(statement.Statement.SpanStart - statement.SpanStart)].Trim(),
        _ => "Loop",
    };

    private static IEnumerable<IOperation> Operations(IOperation root)
    {
        var stack = new Stack<IOperation>();
        stack.Push(root);
        while (stack.Count > 0)
        {
            var operation = stack.Pop();
            yield return operation;
            // Deferred bodies execute separately from the enclosing method.
            if (operation is IAnonymousFunctionOperation or ILocalFunctionOperation or IFlowAnonymousFunctionOperation) continue;
            foreach (var child in operation.ChildOperations.Reverse()) stack.Push(child);
        }
    }

    private static string DecisionKind(IOperation operation)
    {
        foreach (var syntax in operation.Syntax.AncestorsAndSelf())
        {
            if (syntax is IfStatementSyntax statement && statement.Condition.Span.Contains(operation.Syntax.Span)) return "condition";
            if (syntax is WhileStatementSyntax loop && loop.Condition.Span.Contains(operation.Syntax.Span)
                || syntax is DoStatementSyntax doLoop && doLoop.Condition.Span.Contains(operation.Syntax.Span)
                || syntax is ForStatementSyntax forLoop && forLoop.Condition?.Span.Contains(operation.Syntax.Span) == true)
                return "loop";
            if (syntax is CommonForEachStatementSyntax && Operations(operation).OfType<IInvocationOperation>()
                .Any(call => call.IsImplicit && call.TargetMethod.Name is "MoveNext" or "MoveNextAsync")) return "loop";
            if (syntax is SwitchLabelSyntax or SwitchExpressionArmSyntax) return "switch_case";
            if (syntax is StatementSyntax && syntax is not (ExpressionStatementSyntax or ReturnStatementSyntax)) break;
        }
        return "condition";
    }

    private static SourceLocationDto Location(SyntaxNode syntax)
    {
        var span = syntax.GetLocation().GetLineSpan();
        return new() { file_path = syntax.SyntaxTree.FilePath, start_line = span.StartLinePosition.Line + 1,
            start_column = span.StartLinePosition.Character + 1, end_line = span.EndLinePosition.Line + 1,
            end_column = span.EndLinePosition.Character + 1 };
    }

    private static string? Operator(BinaryOperatorKind kind) => kind switch
    {
        BinaryOperatorKind.Equals => "==", BinaryOperatorKind.NotEquals => "!=",
        BinaryOperatorKind.LessThan => "<", BinaryOperatorKind.LessThanOrEqual => "<=",
        BinaryOperatorKind.GreaterThan => ">", BinaryOperatorKind.GreaterThanOrEqual => ">=",
        BinaryOperatorKind.ConditionalAnd => "&&", BinaryOperatorKind.ConditionalOr => "||",
        _ => null,
    };
}
