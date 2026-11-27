using System.Collections.Generic;

namespace UnKnotCode.CSharpAnalyzer.Models;

// File coordinates are one-based UTF-16 positions, with exclusive ends.
internal record EditorRange(int start_line, int start_column, int end_line, int end_column);
internal sealed record SemanticToken(int start_line, int start_column, int end_line, int end_column, string kind)
    : EditorRange(start_line, start_column, end_line, end_column);
internal sealed record MethodReference(int start_line, int start_column, int end_line, int end_column, string target_id)
    : EditorRange(start_line, start_column, end_line, end_column);

internal sealed class EditorMetadata
{
    public int version => 1;
    public List<SemanticToken> tokens { get; } = new();
    public List<MethodReference> references { get; } = new();
}
