namespace CodeGraph.RoslynBridge.Models;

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
