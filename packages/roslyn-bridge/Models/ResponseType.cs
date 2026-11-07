namespace CodeGraph.RoslynBridge.Models;

internal enum ResponseType
{
    Ready,
    Error,
    IndexStarted,
    Progress,
    NodeBatch,
    EdgeBatch,
    IndexComplete,
}
