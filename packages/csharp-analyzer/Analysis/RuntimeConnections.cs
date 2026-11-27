using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp.Syntax;
using Microsoft.CodeAnalysis.Operations;

namespace UnKnotCode.CSharpAnalyzer.Analysis;

// Static runtime candidates, not a trace of what a particular execution calls.
internal sealed class RuntimeConnections
{
    internal sealed record TypeDeclaration(ProjectId Project, INamedTypeSymbol Symbol);
    private readonly List<TypeDeclaration> types;
    private readonly Dictionary<string, List<TypeDeclaration>> typesByKey;
    private readonly Func<IMethodSymbol, ProjectId, string?> resolveMethod;
    private readonly Func<ProjectId, ProjectId, bool> visible;
    private readonly CancellationToken token;
    private readonly Dictionary<string, HashSet<string>> registrations = new();
    private readonly HashSet<string> unknownRegistrations = new();
    private readonly Dictionary<string, HashSet<string>> handlers = new();
    public Dictionary<string, HashSet<string>> Implementations { get; } = new();
    // Keep the conservative invalidation even after the last implementation or
    // handler is deleted, otherwise a cached contract could retain stale edges.
    public bool HasConnections => types.Any(t => t.Symbol.TypeKind == TypeKind.Interface
        || t.Symbol.AllInterfaces.Any(i => i.ContainingNamespace.ToDisplayString() == "MediatR"))
        || Implementations.Count > 0 || handlers.Count > 0;

    public RuntimeConnections(List<TypeDeclaration> declarations,
        IEnumerable<(ProjectId Id, Compilation Compilation)> compilations,
        Func<IMethodSymbol, ProjectId, string?> resolveMethod,
        Func<ProjectId, ProjectId, bool> visible, CancellationToken token)
    {
        types = declarations;
        typesByKey = declarations.GroupBy(t => TypeKey(t.Symbol.OriginalDefinition)).ToDictionary(g => g.Key, g => g.ToList());
        this.resolveMethod = resolveMethod;
        this.visible = visible;
        this.token = token;

        foreach (var (id, compilation) in compilations)

            foreach (var tree in compilation.SyntaxTrees)
            {
                token.ThrowIfCancellationRequested();
                var model = compilation.GetSemanticModel(tree);
                foreach (var call in tree.GetRoot(token).DescendantNodes().OfType<InvocationExpressionSyntax>())
                {
                    token.ThrowIfCancellationRequested();
                    RegisterServices(call, model, id);
                }
            }

        foreach (var type in types.Where(t => !t.Symbol.IsAbstract && t.Symbol.TypeKind is TypeKind.Class or TypeKind.Struct))
            
            foreach (var contract in type.Symbol.AllInterfaces)
            {
                token.ThrowIfCancellationRequested();
                var service = TypeId(contract, type.Project);
                var registered = registrations.GetValueOrDefault(service);
                var include = registered is null || unknownRegistrations.Contains(service)
                    || registered.Contains(ScopedType(type.Project, type.Symbol));
                
                foreach (var member in contract.GetMembers().OfType<IMethodSymbol>())
                {
                    if (type.Symbol.FindImplementationForInterfaceMember(member) is not IMethodSymbol implementation || implementation.IsAbstract) continue;
                    var target = resolveMethod(implementation, type.Project);
                    
                    if (target is null) continue; // Inherited library implementations have no source node.
                    var source = resolveMethod(member, type.Project);
                    
                    if (include && source is not null && source != target) Add(Implementations, source, target);
                    
                    if (IsMediatR(contract, "IRequestHandler") && member.Name == "Handle"
                        && contract.TypeArguments[0] is INamedTypeSymbol request)
                        Add(handlers, TypeId(request, type.Project), target);
                }
            }
    }

    public IEnumerable<string> DispatchTargets(InvocationExpressionSyntax call, SemanticModel model, ProjectId project)
    {
        if (model.GetOperation(call, token) is not IInvocationOperation operation
            || operation.TargetMethod.Name != "Send"
            || !(IsMediatR(operation.TargetMethod.ContainingType, "ISender")
                || IsMediatR(operation.TargetMethod.ContainingType, "IMediator"))) return Array.Empty<string>();
        
        var request = operation.Arguments.FirstOrDefault(a => a.Parameter?.Ordinal == 0)?.Value;
        
        while (request is IConversionOperation conversion) request = conversion.Operand;

        // A request-typed parameter/new expression is knowable; an object/interface
        // variable whose runtime type is unknown must not connect to every handler.
        if (request?.Type is not INamedTypeSymbol type || type.TypeKind is not (TypeKind.Class or TypeKind.Struct)) return Array.Empty<string>();
        
        return handlers.TryGetValue(TypeId(type, project), out var targets) ? targets : Array.Empty<string>();
    }

    private void RegisterServices(InvocationExpressionSyntax call, SemanticModel model, ProjectId project)
    {
        if (model.GetOperation(call, token) is not IInvocationOperation operation) return;

        var method = operation.TargetMethod.ReducedFrom ?? operation.TargetMethod;

        if (method.ContainingNamespace.ToDisplayString() is not ("Microsoft.Extensions.DependencyInjection" or "Microsoft.Extensions.DependencyInjection.Extensions")
            || method.Name is not ("AddScoped" or "AddTransient" or "AddSingleton" or "TryAddScoped" or "TryAddTransient" or "TryAddSingleton")) 
            return;

        INamedTypeSymbol? service = null, implementation = null;

        if (method.TypeArguments.Length > 0)
        {
            service = method.TypeArguments[0] as INamedTypeSymbol;

            if (method.TypeArguments.Length == 2) 
            {
                implementation = method.TypeArguments[1] as INamedTypeSymbol;
            }
            else if (operation.Arguments.All(a => a.Parameter?.Name is not ("implementationFactory" or "implementationInstance")))
            {
                implementation = service;
            }
        }
        else
        {
            foreach (var argument in operation.Arguments)
            {
                var value = argument.Value;

                while (value is IConversionOperation conversion) value = conversion.Operand;

                if (value is not ITypeOfOperation typeOf) continue;

                if (argument.Parameter?.Name == "serviceType") service = typeOf.TypeOperand as INamedTypeSymbol;

                if (argument.Parameter?.Name == "implementationType") implementation = typeOf.TypeOperand as INamedTypeSymbol;
            }
        }

        if (service is null || service.TypeKind == TypeKind.Error) return;

        if (operation.Arguments.Any(a => a.Parameter?.Name is "implementationFactory" or "implementationInstance")) implementation = null;

        var key = TypeId(service, project);

        // Factories/instances are not guessed. Preserve all possible source
        // implementations if a registration for this service is opaque.
        if (implementation is null) { unknownRegistrations.Add(key); return; }

        var declaration = ResolveType(implementation, project);

        if (declaration is not null) Add(registrations, key, ScopedType(declaration.Project, declaration.Symbol));
        
        else Add(registrations, key, "external:" + TypeKey(implementation));
    }

    private TypeDeclaration? ResolveType(INamedTypeSymbol symbol, ProjectId from)
    {
        var key = TypeKey(symbol.OriginalDefinition);

        if (!typesByKey.TryGetValue(key, out var declarations)) return null;

        var candidates = declarations.Where(t => visible(from, t.Project)).ToList();
        var local = candidates.Where(t => t.Project == from).ToList();

        if (local.Count == 1) return local[0];
        
        return candidates.Count == 1 ? candidates[0] : null;
    }
    private string TypeId(INamedTypeSymbol symbol, ProjectId from) =>
        (ResolveType(symbol, from)?.Project.ToString() ?? "external") + ":" + TypeKey(symbol);
    private static string ScopedType(ProjectId project, INamedTypeSymbol symbol) => project + ":" + TypeKey(symbol.OriginalDefinition);
    private static string TypeKey(INamedTypeSymbol symbol) => symbol.ContainingAssembly.Identity + ":" + symbol.ToDisplayString(SymbolDisplayFormat.FullyQualifiedFormat);
    private static bool IsMediatR(INamedTypeSymbol symbol, string name) => symbol.Name == name
        && symbol.ContainingNamespace.ToDisplayString() == "MediatR" && symbol.ContainingAssembly.Name == "MediatR";
    private static void Add(Dictionary<string, HashSet<string>> map, string key, string value)
    {
        if (!map.TryGetValue(key, out var values)) map[key] = values = new();
        values.Add(value);
    }
}
