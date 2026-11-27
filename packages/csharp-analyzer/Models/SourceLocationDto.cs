namespace UnKnotCode.CSharpAnalyzer.Models;

internal sealed class SourceLocationDto
{
    // Path to the source file containing this declaration.
    public string file_path { get; set; } = string.Empty;
    // One-based line where the source range begins; zero means unavailable.
    public int start_line { get; set; }
    // One-based column where the source range begins; zero means unavailable.
    public int start_column { get; set; }
    // One-based line of the exclusive source range end; zero means unavailable.
    public int end_line { get; set; }
    // One-based column of the exclusive source range end; zero means unavailable.
    public int end_column { get; set; }
}
