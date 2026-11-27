using System.Linq;
using Microsoft.CodeAnalysis;
using UnKnotCode.CSharpAnalyzer.Models;

namespace UnKnotCode.CSharpAnalyzer.Analysis;

/// <summary>
/// Renders symbols and declaration locations. Indexer supplies the scoped id.
/// </summary>
internal static class MethodRenderer
{
    public static MethodNodeDto ToMethodDto(
        IMethodSymbol symbol,
        string id,
        string fallbackFile,
        Location? declarationLocation = null)
    {
        var location = symbol.Locations.FirstOrDefault(l => l.IsInSource);
        return new MethodNodeDto
        {
            id = id,
            name = symbol.Name,
            arguments = BuildArguments(symbol),
            signature = symbol.Name + "(" + string.Join(", ", symbol.Parameters.Select(p => p.ToDisplayString(
                SymbolDisplayFormat.MinimallyQualifiedFormat.WithParameterOptions(SymbolDisplayParameterOptions.IncludeType
                    | SymbolDisplayParameterOptions.IncludeName | SymbolDisplayParameterOptions.IncludeParamsRefOut)))) + ")",
            // CSharpErrorMessageFormat renders the fully-qualified signature
            // (namespace + containing type + name + qualified parameter
            // types). `FullyQualifiedFormat` skips the containing type for
            // methods in Roslyn 4.x, so we avoid it for FQNs.
            fully_qualified_name = symbol.ToDisplayString(SymbolDisplayFormat.CSharpErrorMessageFormat),
            display_name = BuildDisplayName(symbol),
            containing_type = symbol.ContainingType?.ToDisplayString() ?? string.Empty,
            file_path = declarationLocation?.SourceTree?.FilePath ?? location?.SourceTree?.FilePath ?? fallbackFile,
            // A declaration span (rather than the identifier's span) lets the
            // desktop editor display the complete selected method.
            location = ToLocation(declarationLocation ?? location),
        };
    }

    private static string BuildDisplayName(IMethodSymbol symbol)
    {
        var type = symbol.ContainingType?.Name ?? "?";
        return $"{type}.{symbol.Name}{BuildArguments(symbol)}";
    }

    private static string BuildArguments(IMethodSymbol symbol) => "(" + string.Join(", ",
        symbol.Parameters.Select(p => p.Type.ToDisplayString(SymbolDisplayFormat.MinimallyQualifiedFormat))) + ")";

    private static SourceLocationDto ToLocation(Location? loc)
    {
        if (loc is null || loc.SourceTree is null || !loc.IsInSource)
            return new SourceLocationDto();
        var span = loc.GetLineSpan();
        return new SourceLocationDto
        {
            file_path = loc.SourceTree.FilePath,
            start_line = span.StartLinePosition.Line + 1,
            start_column = span.StartLinePosition.Character + 1,
            end_line = span.EndLinePosition.Line + 1,
            end_column = span.EndLinePosition.Character + 1,
        };
    }
}
