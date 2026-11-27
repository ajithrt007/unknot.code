namespace UnKnotCode.CSharpAnalyzer.Models;

internal sealed class MethodNodeDto
{
    // Stable node identifier that distinguishes overloads and project scopes.
    public string id { get; set; } = string.Empty;
    // Method or entry-point name without its containing type or parameters.
    public string name { get; set; } = string.Empty;
    // Parameter types enclosed in parentheses, without the method or type name.
    public string arguments { get; set; } = "()";
    // Display signature includes parameter types and names; symbol ids stay unchanged.
    public string signature { get; set; } = "";
    // Method signature including its namespace, containing type, and parameter types.
    public string fully_qualified_name { get; set; } = string.Empty;
    // Short method signature including the declaring type, used in search results.
    public string display_name { get; set; } = string.Empty;
    // Name of the declaring type, including its namespace.
    public string containing_type { get; set; } = string.Empty;
    // Path to the source file containing this declaration.
    public string file_path { get; set; } = string.Empty;
    // Source range used to navigate to and edit the complete declaration.
    public SourceLocationDto location { get; set; } = new();
}
