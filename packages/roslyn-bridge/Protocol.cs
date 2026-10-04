using System;
using System.Collections.Generic;
using System.Text;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;

using CodeGraph.RoslynBridge.Models;

namespace CodeGraph.RoslynBridge;

internal sealed class ProtocolWriter
{
    private readonly SemaphoreSlim gate = new(1, 1);
    public async Task Send(object value)
    {
        var json = JsonSerializer.Serialize(value);
        await gate.WaitAsync();
        try
        {
            await Console.Out.WriteLineAsync(json);
            await Console.Out.FlushAsync();
        }
        finally { gate.Release(); }
    }
    public async Task Batch<T>(WorkerRequest request, string type, string scope, IEnumerable<T> records)
    {
        var batch = new List<T>();
        var bytes = 0;
        foreach (var item in records)
        {
            var size = Encoding.UTF8.GetByteCount(JsonSerializer.Serialize(item));
            if (size > 1024 * 1024) throw new InvalidOperationException("An index record exceeds the protocol size limit.");
            if (batch.Count > 0 && (batch.Count == 250 || bytes + size > 1000 * 1024))
            {
                await Send(new { version = 1, type, request.request_id, request.project_id, scope_key = scope, items = batch });
                batch.Clear(); bytes = 0;
            }
            batch.Add(item); bytes += size;
        }
        if (batch.Count > 0) await Send(new { version = 1, type, request.request_id, request.project_id, scope_key = scope, items = batch });
    }
}
