using System.Collections.Generic;

namespace UnKnotCode.CSharpAnalyzer.Models;

internal sealed class ExecutionFlow
{
    public int version { get; set; } = 1;
    public string status { get; set; } = "available";
    public string? message { get; set; }
    public List<FlowNode> nodes { get; set; } = new();
    public List<FlowEdge> edges { get; set; } = new();
    public List<FlowLoop> loops { get; set; } = new();
    public List<FlowRegion> regions { get; set; } = new();
}

internal sealed class FlowRegion
{
    public string id { get; set; } = "";
    public string kind { get; set; } = "loop";
    public string label { get; set; } = "";
    public SourceLocationDto location { get; set; } = new();
    public List<string> node_ids { get; set; } = new();
}

internal sealed class FlowLoop
{
    public string id { get; set; } = "";
    public string code { get; set; } = "";
    public SourceLocationDto location { get; set; } = new();
    public List<string> node_ids { get; set; } = new();
}

internal sealed class FlowNode
{
    public string id { get; set; } = "";
    public string kind { get; set; } = "statements";
    public string label { get; set; } = "";
    public SourceLocationDto? location { get; set; }
    public List<FlowCall> calls { get; set; } = new();
}

internal sealed class FlowCall
{
    public string label { get; set; } = "";
    public string target_id { get; set; } = "";
}

internal sealed class FlowEdge
{
    public string id { get; set; } = "";
    public string source { get; set; } = "";
    public string target { get; set; } = "";
    public string label { get; set; } = "";
    public string kind { get; set; } = "next";
}
