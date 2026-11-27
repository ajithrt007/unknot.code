using System;
using System.Collections.Generic;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Threading;
using System.Threading.Tasks;

using UnKnotCode.CSharpAnalyzer.Models;
using UnKnotCode.CSharpAnalyzer.Analysis;

namespace UnKnotCode.CSharpAnalyzer;

internal sealed class ProtocolWriter
{
    private readonly SemaphoreSlim gate = new(1, 1);
    private static readonly JsonSerializerOptions batchOptions = new()
    {
        Converters = { new JsonStringEnumConverter(JsonNamingPolicy.SnakeCaseLower, allowIntegerValues: false) },
    };
    private static readonly JsonSerializerOptions options = new()
    {
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
        Converters = { new JsonStringEnumConverter(JsonNamingPolicy.SnakeCaseLower, allowIntegerValues: false) },
    };

    public Task Send(
        ResponseType type,
        string? requestId = null,
        string? projectId = null,
        ErrorCode? code = null,
        string? message = null,
        string? sdk = null,
        string? framework = null,
        string[]? affectedScopes = null,
        string[]? allScopes = null,
        string[]? watchRoots = null,
        string? stage = null,
        string? detail = null,
        int? nodes = null,
        int? edges = null,
        long? changeSeq = null,
        int version = 1)
    {
        var json = JsonSerializer.Serialize(new
        {
            version, type, request_id = requestId, project_id = projectId, code, message, sdk, framework,
            affected_scopes = affectedScopes, all_scopes = allScopes, watch_roots = watchRoots,
            stage, detail, nodes, edges, change_seq = changeSeq,
        }, options);
        return Write(json);
    }

    public Task Warning(WorkerRequest request, DependencyWarning warning)
    {
        var json = JsonSerializer.Serialize(new
        {
            version = 1, type = ResponseType.Warning, request.request_id, request.project_id,
            warning.code, warning.message, warning.file_path,
        }, options);
        return Write(json);
    }

    private Task Send<T>(WorkerRequest request, ResponseType type, string scope, IEnumerable<T> items, int version = 1)
    {
        var json = JsonSerializer.Serialize(new
        {
            version, type, request.request_id, request.project_id, scope_key = scope, items,
        }, batchOptions);
        return Write(json);
    }

    private async Task Write(string json)
    {
        await gate.WaitAsync();
        try
        {
            await Console.Out.WriteLineAsync(json);
            await Console.Out.FlushAsync();
        }
        finally { gate.Release(); }
    }

    public async Task Batch<T>(WorkerRequest request, ResponseType type, string scope, IEnumerable<T> records)
    {
        var batch = new List<T>();
        var bytes = 0;
        foreach (var item in records)
        {
            var size = Encoding.UTF8.GetByteCount(JsonSerializer.Serialize(item));
            if (size > 1024 * 1024) throw new InvalidOperationException("An index record exceeds the protocol size limit.");
            if (batch.Count > 0 && (batch.Count == 250 || bytes + size > 1000 * 1024))
            {
                await Send(request, type, scope, batch);
                batch.Clear(); bytes = 0;
            }
            batch.Add(item); bytes += size;
        }
        if (batch.Count > 0) await Send(request, type, scope, batch);
    }
}
