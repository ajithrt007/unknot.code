namespace UnKnotCode.CSharpAnalyzer.Models;

internal sealed class IndexedNode
{
    // Stable node identifier that distinguishes overloads and project scopes.
    public string id { get; set; } = "";
    // Graph node category, such as method or entry_point.
    public string kind { get; set; } = "method";
    // Source language identifier used by the graph, currently csharp.
    public string language { get; set; } = "csharp";
    // Method or entry-point name without its containing type or parameters.
    public string name { get; set; } = "";
    // Parameter types enclosed in parentheses, without the method or type name.
    public string arguments { get; set; } = "()";
    public string signature { get; set; } = "";
    // Short method signature including the declaring type, used in search results.
    public string display_name { get; set; } = "";
    // Method signature including its namespace, containing type, and parameter types.
    public string fully_qualified_name { get; set; } = "";
    // Name of the declaring type, including its namespace.
    public string containing_type { get; set; } = "";
    // Path to the source file containing this declaration.
    public string file_path { get; set; } = "";
    // Source range used to navigate to and edit the complete declaration.
    public SourceLocationDto location { get; set; } = new();
    public EditorMetadata editor_metadata { get; set; } = new();
    public ExecutionFlow execution_flow { get; set; } = new();
    // Complete declaration text, or the statements of a top-level entry point.
    public string source_text { get; set; } = "";
}
