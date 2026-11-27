using System;
using System.Threading;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;
using Microsoft.CodeAnalysis.Text;
using UnKnotCode.CSharpAnalyzer.Models;

namespace UnKnotCode.CSharpAnalyzer.Analysis;

internal static class EditorSemantics
{
    public static EditorMetadata Build(SyntaxNode root, TextSpan span, SemanticModel model,
        Func<IMethodSymbol, string?> resolve, CancellationToken token)
    {
        var result = new EditorMetadata();
        foreach (var identifier in root.DescendantTokens(span))
        {
            token.ThrowIfCancellationRequested();
            if (!span.Contains(identifier.Span) || !identifier.IsKind(SyntaxKind.IdentifierToken)) continue;
            var parent = identifier.Parent;
            ISymbol? symbol = parent switch
            {
                SimpleNameSyntax name => model.GetSymbolInfo(name, token).Symbol,
                VariableDeclaratorSyntax declaration when declaration.Identifier == identifier => model.GetDeclaredSymbol(declaration, token),
                ParameterSyntax parameter when parameter.Identifier == identifier => model.GetDeclaredSymbol(parameter, token),
                TypeParameterSyntax parameter => model.GetDeclaredSymbol(parameter, token),
                MethodDeclarationSyntax method when method.Identifier == identifier => model.GetDeclaredSymbol(method, token),
                ConstructorDeclarationSyntax constructor when constructor.Identifier == identifier => model.GetDeclaredSymbol(constructor, token),
                LocalFunctionStatementSyntax local when local.Identifier == identifier => model.GetDeclaredSymbol(local, token),
                SingleVariableDesignationSyntax variable => model.GetDeclaredSymbol(variable, token),
                ForEachStatementSyntax loop when loop.Identifier == identifier => model.GetDeclaredSymbol(loop, token),
                CatchDeclarationSyntax caught when caught.Identifier == identifier => model.GetDeclaredSymbol(caught, token),
                _ => null,
            };
            if (symbol is IAliasSymbol alias) symbol = alias.Target;
            // Inferred 'var' remains a keyword in the lexical C# tokenizer.
            var kind = parent is IdentifierNameSyntax { IsVar: true, Parent: VariableDeclarationSyntax or ForEachStatementSyntax or DeclarationExpressionSyntax } && identifier.Text == "var" ? null : Kind(symbol);
            var position = root.SyntaxTree.GetLineSpan(identifier.Span).Span;
            var start = position.Start;
            var end = position.End;
            if (kind is not null)
                result.tokens.Add(new(start.Line + 1, start.Character + 1, end.Line + 1, end.Character + 1, kind));

            // A constructor's type name binds to a type; resolve the creation itself.
            // Use the final name in qualified/generic types, never their type arguments.
            var creation = parent;
            while (creation is NameSyntax or NullableTypeSyntax) creation = creation.Parent;
            IMethodSymbol? target = symbol as IMethodSymbol;
            if (creation is ObjectCreationExpressionSyntax created && ConstructorName(created.Type) == identifier)
                target = model.GetSymbolInfo(created, token).Symbol as IMethodSymbol;
            if (parent is SimpleNameSyntax && target is not null && resolve(target) is { } id)
                result.references.Add(new(start.Line + 1, start.Character + 1, end.Line + 1, end.Character + 1, id));
        }
        // Target-typed new has no method name; make its 'new' keyword navigable.
        foreach (var node in root.DescendantNodes(span))
        {
            token.ThrowIfCancellationRequested();
            if (node is not ImplicitObjectCreationExpressionSyntax created || !span.Contains(created.Span)
                || model.GetSymbolInfo(created, token).Symbol is not IMethodSymbol method || resolve(method) is not { } id) continue;
            var position = root.SyntaxTree.GetLineSpan(created.NewKeyword.Span).Span;
            result.references.Add(new(position.Start.Line + 1, position.Start.Character + 1,
                position.End.Line + 1, position.End.Character + 1, id));
        }
        return result;
    }

    private static SyntaxToken ConstructorName(TypeSyntax type) => type switch
    {
        SimpleNameSyntax name => name.Identifier,
        QualifiedNameSyntax name => ConstructorName(name.Right),
        AliasQualifiedNameSyntax name => name.Name.Identifier,
        _ => default,
    };

    private static string? Kind(ISymbol? symbol) => symbol switch
    {
        ITypeParameterSymbol => "typeParameter",
        INamedTypeSymbol type => type.TypeKind switch
        {
            TypeKind.Interface => "interface",
            TypeKind.Struct => "struct",
            TypeKind.Enum => "enum",
            TypeKind.Error => null,
            _ => "class",
        },
        IMethodSymbol => "method",
        IPropertySymbol => "property",
        IFieldSymbol field => field.ContainingType?.TypeKind == TypeKind.Enum ? "enumMember" : "field",
        IEventSymbol => "property",
        IParameterSymbol => "parameter",
        ILocalSymbol => "variable",
        INamespaceSymbol => "namespace",
        _ => null,
    };
}
