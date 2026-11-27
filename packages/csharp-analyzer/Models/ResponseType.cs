namespace UnKnotCode.CSharpAnalyzer.Models;

internal enum ResponseType
{
    Ready,
    Error,
    IndexStarted,
    Progress,
    Warning,
    NodeBatch,
    EdgeBatch,
    IndexComplete,
}
