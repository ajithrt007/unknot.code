using System;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Build.Locator;
using CodeGraph.RoslynBridge.Models;

namespace CodeGraph.RoslynBridge;

public static class Program
{
    public static async Task<int> Main()
    {
        var output = new ProtocolWriter();
        try
        {
            var instance = MSBuildLocator.RegisterDefaults();
            await output.Send(new { type = "ready", version = 1, sdk = instance.Version.ToString(), framework = System.Runtime.InteropServices.RuntimeInformation.FrameworkDescription });
        }
        catch (Exception ex)
        {
            await output.Send(new { type = "error", version = 1, code = "sdk_missing", message = "Install a compatible .NET SDK (8+). " + ex.Message });
            return 1;
        }
        Task? running = null;
        CancellationTokenSource? cancellation = null;
        string? activeId = null;
        while (await Console.In.ReadLineAsync() is { } line)
        {
            WorkerRequest? request;
            try { request = JsonSerializer.Deserialize<WorkerRequest>(line); }
            catch (JsonException ex)
            {
                await output.Send(new { version = 1, type = "error", code = "invalid_request", message = ex.Message });
                continue;
            }
            if (request is null || request.version != 1) continue;
            if (request.type == RequestType.Shutdown) break;
            var currentId = Volatile.Read(ref activeId);
            if (request.type == RequestType.Cancel)
            {
                if (request.request_id == currentId) cancellation?.Cancel();
                continue;
            }
            if (request.type != RequestType.Index) continue;
            if (running is { IsCompleted: false } && currentId is not null)
            {
                await output.Send(new { version = 1, type = "error", request.request_id, request.project_id, code = "busy", message = "Only one indexing request may run at a time." });
                continue;
            }
            if (running is not null) await running;
            cancellation?.Dispose();
            cancellation = new CancellationTokenSource();
            Volatile.Write(ref activeId, request.request_id);
            var token = cancellation.Token;
            running = Task.Run(async () =>
            {
                try
                {
                    var result = await Indexer.Run(request, output, token);
                    Interlocked.Exchange(ref activeId, null);
                    await output.Send(new { version = 1, type = "index_complete", request.request_id, request.project_id, result.nodes, result.edges, request.change_seq });
                }
                catch (OperationCanceledException)
                {
                    Interlocked.Exchange(ref activeId, null);
                    await output.Send(new { version = 1, type = "error", request.request_id, request.project_id, code = "cancelled", message = "Indexing cancelled." });
                }
                catch (Exception ex)
                {
                    Interlocked.Exchange(ref activeId, null);
                    await output.Send(new { version = 1, type = "error", request.request_id, request.project_id, code = "index_failed", message = ex.Message });
                }
            });
        }
        cancellation?.Cancel();
        if (running is not null) await running;
        cancellation?.Dispose();
        return 0;
    }
}
