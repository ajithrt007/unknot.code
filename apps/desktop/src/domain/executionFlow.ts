import type { ExecutionFlow, FlowEdge, FlowNode, FlowRegion, SourceLocation } from "./method";

export function executionRegions(flow: ExecutionFlow): FlowRegion[] {
  return flow.regions?.length ? flow.regions : (flow.loops ?? []).map(loop => ({
    id: loop.id, kind: "loop", label: loop.code.split(/[\n{]/)[0].trim(), location: loop.location, node_ids: loop.node_ids,
  }));
}

function contains(outer: SourceLocation, inner: SourceLocation): boolean {
  return outer.file_path === inner.file_path
    && (outer.start_line < inner.start_line || outer.start_line === inner.start_line && outer.start_column <= inner.start_column)
    && (outer.end_line > inner.end_line || outer.end_line === inner.end_line && outer.end_column >= inner.end_column);
}
const regionSize = (region: FlowRegion) => (region.location.end_line - region.location.start_line) * 1000000
  + region.location.end_column - region.location.start_column;

export interface ExecutionHierarchy {
  regions: FlowRegion[];
  parents: Map<string, string>;
  owners: Map<string, string>;
}

export function executionHierarchy(flow: ExecutionFlow): ExecutionHierarchy {
  const regions = executionRegions(flow).slice().sort((a, b) => regionSize(a) - regionSize(b));
  const parents = new Map<string, string>(), owners = new Map<string, string>();
  for (const region of regions) {
    const parent = regions.find(candidate => candidate.id !== region.id && regionSize(candidate) > regionSize(region)
      && contains(candidate.location, region.location));
    if (parent) parents.set(region.id, parent.id);
    for (const id of region.node_ids) if (!owners.has(id)) owners.set(id, region.id);
  }
  return { regions, parents, owners };
}

function includeEmptyRegions(flow: ExecutionFlow): ExecutionFlow {
  const regions = executionRegions(flow).map(region => ({ ...region, node_ids: [...region.node_ids] }));
  const nodes = [...flow.nodes];
  for (const region of regions) {
    if (region.node_ids.length || regions.some(child => child.id !== region.id && regionSize(child) < regionSize(region) && contains(region.location, child.location))) continue;
    const id = `${region.id}:empty`;
    nodes.push({ id, kind: "code", label: "Empty block", location: region.location, calls: [] });
    for (const container of regions) if (contains(container.location, region.location)) container.node_ids.push(id);
  }
  return { ...flow, nodes, regions };
}

function combinedLocation(nodes: FlowNode[]): SourceLocation | null {
  const locations = nodes.flatMap(node => node.location ? [node.location] : []);
  if (!locations.length || locations.some(location => location.file_path !== locations[0].file_path)) return null;
  const start = locations.reduce((a, b) => a.start_line < b.start_line || (a.start_line === b.start_line && a.start_column < b.start_column) ? a : b);
  const end = locations.reduce((a, b) => a.end_line > b.end_line || (a.end_line === b.end_line && a.end_column > b.end_column) ? a : b);
  return { ...start, end_line: end.end_line, end_column: end.end_column };
}

/** Present maximal straight-line runs as Code, retaining every branch and shared continuation. */
export function groupExecutionFlow(input: ExecutionFlow): ExecutionFlow {
  const flow = includeEmptyRegions(input);
  const scopes = executionHierarchy(flow).owners;
  const codeKinds = new Set<FlowNode["kind"]>(["code", "statements", "call", "return", "throw", "merge"]);
  const nodes = new Map(flow.nodes.map(node => [node.id, { ...node, kind: codeKinds.has(node.kind) ? "code" as const : node.kind }]));
  const edges = new Map(flow.edges.map(edge => [edge.id, {
    ...edge, label: edge.kind === "true" || edge.kind === "false" ? edge.kind : edge.label,
  }]));
  const incoming = new Map(flow.nodes.map(node => [node.id, new Set<string>()]));
  const outgoing = new Map(flow.nodes.map(node => [node.id, new Set<string>()]));
  for (const edge of edges.values()) {
    outgoing.get(edge.source)?.add(edge.id);
    incoming.get(edge.target)?.add(edge.id);
  }
  // Empty compiler blocks introduce no code or decision. Bypass them while keeping
  // incoming true/false edges distinct, including when both now have the same target.
  for (const node of flow.nodes) {
    if (node.kind !== "merge" || node.calls.length || outgoing.get(node.id)!.size !== 1) continue;
    const next = edges.get([...outgoing.get(node.id)!][0])!;
    if (next.target === node.id) {
      const loop = nodes.get(node.id)!;
      loop.kind = "loop";
      loop.label = "Repeat";
      continue;
    }
    if (next.kind !== "next" || scopes.get(node.id) !== scopes.get(next.target)) continue;
    for (const id of incoming.get(node.id)!) {
      edges.get(id)!.target = next.target;
      incoming.get(next.target)!.add(id);
    }
    incoming.get(next.target)!.delete(next.id);
    edges.delete(next.id);
    outgoing.delete(node.id);
    incoming.delete(node.id);
    nodes.delete(node.id);
  }
  const normal = (ids: Set<string>) => [...ids].map(id => edges.get(id)!).filter(edge => edge.kind !== "exception");
  const onlyEdge = (ids: Set<string>) => { const candidates = normal(ids); return candidates.length === 1 ? candidates[0] : null; };
  const predecessor = (node: FlowNode) => {
    const edge = onlyEdge(incoming.get(node.id)!);
    if (!edge || edge.kind !== "next" || edge.source === node.id) return null;
    const previous = nodes.get(edge.source)!;
    return previous.kind === "code" && normal(outgoing.get(previous.id)!).length === 1 && scopes.get(previous.id) === scopes.get(node.id) ? previous : null;
  };
  const owner = new Map<string, string>();
  const internalEdges = new Set<string>();
  const grouped: FlowNode[] = [];
  const appendGroup = (head: FlowNode) => {
    if (owner.has(head.id)) return;
    const parts: FlowNode[] = [];
    let current = head;
    while (true) {
      owner.set(current.id, head.id);
      parts.push(current);
      if (current.kind !== "code") break;
      const edge = onlyEdge(outgoing.get(current.id)!);
      const next = edge && nodes.get(edge.target);
      if (!edge || edge.kind !== "next" || !next || next.kind !== "code" || owner.has(next.id) || normal(incoming.get(next.id)!).length !== 1 || scopes.get(current.id) !== scopes.get(next.id)) break;
      internalEdges.add(edge.id);
      current = next;
    }
    const calls = new Map(parts.flatMap(node => node.calls).map(call => [call.target_id, call]));
    grouped.push({ ...head, label: parts.map(node => node.label).join("\n"),
      location: combinedLocation(parts), calls: [...calls.values()] });
  };
  // Start at run boundaries, then handle closed cycles that have no unique first block.
  for (const node of nodes.values()) if (node.kind !== "code" || !predecessor(node)) appendGroup(node);
  for (const node of nodes.values()) appendGroup(node);
  const groupedEdges: FlowEdge[] = [...edges.values()].filter(edge => !internalEdges.has(edge.id)).map(edge => ({
    ...edge, source: owner.get(edge.source)!, target: owner.get(edge.target)!,
  }));
  const seenExceptions = new Set<string>();
  const uniqueEdges = groupedEdges.filter(edge => {
    if (edge.kind !== "exception") return true;
    const key = JSON.stringify([edge.source, edge.target, edge.label]);
    if (seenExceptions.has(key)) return false;
    seenExceptions.add(key); return true;
  });
  const regions = executionRegions(flow).map(region => ({ ...region,
    node_ids: [...new Set(region.node_ids.flatMap(id => owner.has(id) ? [owner.get(id)!] : []))],
  }));
  return { ...flow, nodes: grouped, edges: uniqueEdges, regions };
}
