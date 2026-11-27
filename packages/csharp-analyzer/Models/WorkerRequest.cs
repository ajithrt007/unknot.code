using System;

namespace UnKnotCode.CSharpAnalyzer.Models;

internal sealed class WorkerRequest
{
    // Protocol version used to validate compatibility with the desktop client.
    public int version { get; set; }
    // Worker operation to perform: index, cancel, or shutdown.
    public RequestType type { get; set; }
    // Request identifier used to correlate events and cancellation with a job.
    public string request_id { get; set; } = "";
    // Desktop workspace root identifier associated with this indexing job.
    public string project_id { get; set; } = "";
    // Path to the directory, solution, or C# project to index.
    public string root_path { get; set; } = "";
    // Whether to index every project scope instead of only affected scopes.
    public bool full_index { get; set; }
    // Changed source file paths used to select affected projects for incremental indexing.
    public string[] changed_paths { get; set; } = Array.Empty<string>();
    // Workspace change sequence echoed on completion to track which edits were indexed.
    public long change_seq { get; set; }
}
