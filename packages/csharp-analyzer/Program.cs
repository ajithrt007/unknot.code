using System;
using System.Text;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Build.Locator;
using UnKnotCode.CSharpAnalyzer.Models;

namespace UnKnotCode.CSharpAnalyzer;

public static class Program
{
    public static async Task<int> Main()
    {
        Console.InputEncoding = new UTF8Encoding(false);
        Console.OutputEncoding = new UTF8Encoding(false);
        var output = new ProtocolWriter();
        if (!await EnsureSdkPresentAsync(output)) return 1;

        Task? running = null;
        CancellationTokenSource? cancellation = null;
        string? activeId = null;
        bool shutdownRequested = false;

        while (!shutdownRequested && await Console.In.ReadLineAsync() is { } line)
        {
            var request = await ParseRequestOrReportErrorAsync(line, output);
            if (request is null) continue;
            var currentId = Volatile.Read(ref activeId);

            switch (request.type)
            {
                case RequestType.Shutdown:
                    shutdownRequested = true;
                    break;

                case RequestType.Cancel:
                    if (request.request_id == currentId) cancellation?.Cancel();
                    break;

                case RequestType.Index:
                    if (running is { IsCompleted: false } && currentId is not null)
                    {
                        await output.Send(ResponseType.Error, requestId: request.request_id,
                            projectId: request.project_id, code: ErrorCode.Busy,
                            message: "Only one indexing request may run at a time.");
                        break;
                    }
                    if (running is not null) await running;
                    cancellation?.Dispose();
                    cancellation = new CancellationTokenSource();
                    Volatile.Write(ref activeId, request.request_id);
                    var token = cancellation.Token;
                    running = Task.Run(() => ProcessRequestAsync(request, output,
                        () => Interlocked.Exchange(ref activeId, null), token));
                    break;

            }
        }

        cancellation?.Cancel();
        if (running is not null) await running;
        cancellation?.Dispose();
        return 0;
    }

    private static async Task<bool> EnsureSdkPresentAsync(ProtocolWriter outputWriter)
    {
        try
        {
            var instance = MSBuildLocator.RegisterDefaults();
            await outputWriter.Send(
                ResponseType.Ready,
                sdk: instance.Version.ToString(),
                framework: System.Runtime.InteropServices.RuntimeInformation.FrameworkDescription);
            return true;
        }
        catch (Exception ex)
        {
            await outputWriter.Send(
                ResponseType.Error,
                code: ErrorCode.SdkMissing,
                message: $"Could not locate a compatible MSBuild installation for the analyzer running on {System.Runtime.InteropServices.RuntimeInformation.FrameworkDescription}. " +
                    "Check the installed SDKs, their architecture, DOTNET_ROOT, and any global.json SDK requirements. " + ex.Message);
            return false;
        }
    }

    private static async Task<WorkerRequest?> ParseRequestOrReportErrorAsync(string line, ProtocolWriter output)
    {
        try
        {
            var request = JsonSerializer.Deserialize<WorkerRequest>(line);
            if (request is null || request.version != 1) return null;
            return request;
        }
        catch (JsonException ex)
        {
            await output.Send(ResponseType.Error, code: ErrorCode.InvalidRequest, message: ex.Message);
            return null;
        }
    }

    private static async Task ProcessRequestAsync(WorkerRequest request, ProtocolWriter output, Action complete, CancellationToken token)
    {
        try
        {
            var result = await Indexer.Run(request, output, token);
            complete();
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
            complete();
            await output.Send(
                ResponseType.Error,
                requestId: request.request_id,
                projectId: request.project_id,
                code: ErrorCode.Cancelled,
                message: "Indexing cancelled.");
        }
        catch (Exception ex)
        {
            complete();
            await output.Send(
                ResponseType.Error,
                requestId: request.request_id,
                projectId: request.project_id,
                code: ErrorCode.IndexFailed,
                message: ex.Message);
        }
    }

}
