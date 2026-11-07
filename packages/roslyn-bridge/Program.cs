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
        await EnsureSdkPresentAsync(output);

        Task? running = null;
        CancellationTokenSource? cancellation = null;
        string? activeId = null;
        bool shutdownRequested = false;

        while (!shutdownRequested && await Console.In.ReadLineAsync() is { } line)
        {
            var request = await ParseRequestOrReportErrorAsync(line, output);
            var currentId = Volatile.Read(ref activeId);

            switch (request.type)
            {
                case RequestType.Shutdown:
                    shutdownRequested = true;
                    break;

                case RequestType.Cancel:
                    if (request.request_id == currentId)
                        cancellation?.Cancel();
                    else
                        await output.Send(
                            ResponseType.Error,
                            requestId: request.request_id,
                            projectId: request.project_id,
                            code: ErrorCode.InvalidRequest,
                            message: $"Request not available to cancel.");
                    break;

                case RequestType.Index:
                    if ((running is { IsCompleted: false }) && currentId is not null)
                    {
                        await output.Send(
                            ResponseType.Error, 
                            requestId: request.request_id, 
                            projectId: request.project_id, 
                            code: ErrorCode.Busy, 
                            message: "Only one indexing request may run at a time.");
                        await running;
                    }
                    else
                    {
                        cancellation?.Dispose();
                        cancellation = new CancellationTokenSource();
                        Volatile.Write(ref activeId, request.request_id);
                        var token = cancellation.Token;

                        running = Task.Run(() => ProcessRequestAsync(request, output, currentId, token));
                    }

                    break;

                default:
                    await output.Send(
                        ResponseType.Error, 
                        requestId: request.request_id, 
                        projectId: request.project_id, 
                        code: ErrorCode.InvalidRequest, 
                        message: $"Unknown request type: {request.type}");
                    break;
            }
        }
        
        cancellation?.Cancel();
        if (running is not null) await running;
        cancellation?.Dispose();
        return 0;
    }

    private static async Task EnsureSdkPresentAsync(ProtocolWriter outputWriter)
    {
        try
        {
            var instance = MSBuildLocator.RegisterDefaults();
            await outputWriter.Send(
                ResponseType.Ready, 
                sdk: instance.Version.ToString(), 
                framework: System.Runtime.InteropServices.RuntimeInformation.FrameworkDescription);
        }
        catch (InvalidOperationException ex)
        {
            await outputWriter.Send(
                ResponseType.Error, 
                code: ErrorCode.SdkMissing, 
                message: "Install a compatible .NET SDK (8+). " + ex.Message);
            throw;
        }
    }

    private static async Task<WorkerRequest> ParseRequestOrReportErrorAsync(string line, ProtocolWriter output)
    {
        try
        {
            var request = JsonSerializer.Deserialize<WorkerRequest>(line);
            if (request is null || request.version != 1) throw new JsonException("Invalid request format.");
            return request;
        }
        catch (JsonException ex)
        {
            await output.Send(ResponseType.Error, code: ErrorCode.InvalidRequest, message: ex.Message);
            throw;
        }
    }

    private static async Task ProcessRequestAsync(WorkerRequest request, ProtocolWriter output, string? activeId, CancellationToken token)
    {
        try
        {
            var result = await Indexer.Run(request, output, token);
            Interlocked.Exchange(ref activeId, null);
            await output.Send(
                ResponseType.IndexComplete, 
                requestId: request.request_id, 
                projectId: request.project_id, 
                nodes: result.nodes, 
                edges: result.edges, 
                changeSeq: request.change_seq);
        }
        catch (OperationCanceledException)
        {
            Interlocked.Exchange(ref activeId, null);
            await output.Send(
                ResponseType.Error, 
                requestId: request.request_id, 
                projectId: request.project_id, 
                code: ErrorCode.Cancelled, 
                message: "Indexing cancelled.");
        }
        catch (Exception ex)
        {
            Interlocked.Exchange(ref activeId, null);
            await output.Send(
                ResponseType.Error, 
                requestId: request.request_id, 
                projectId: request.project_id, 
                code: ErrorCode.IndexFailed, 
                message: ex.Message);
        }
    }

}
