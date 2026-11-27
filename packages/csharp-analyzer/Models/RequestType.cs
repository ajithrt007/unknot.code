using System.Text.Json;
using System.Text.Json.Serialization;

namespace UnKnotCode.CSharpAnalyzer.Models;

[JsonConverter(typeof(RequestTypeJsonConverter))]
internal enum RequestType
{
    Unknown,
    Index,
    Cancel,
    Shutdown,
}

internal sealed class RequestTypeJsonConverter : JsonStringEnumConverter<RequestType>
{
    public RequestTypeJsonConverter() : base(JsonNamingPolicy.CamelCase, allowIntegerValues: false) { }
}
