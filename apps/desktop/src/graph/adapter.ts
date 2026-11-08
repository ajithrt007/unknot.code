// Adapter: domain `MethodGraph` -> React Flow `Node[]` / `Edge[]`.
//
// React Flow's `Node`/`Edge` shapes are presentation-layer concerns.
// Components should never construct them inline; they should consume the
// helpers exported here so the boundary stays clean.

import type { CSSProperties } from "react";
import { GRAPH_COLORS } from "./colors";
import { graphOps } from "../domain/method";
import type { Edge, Node, MarkerType } from "reactflow";
import { executionHierarchy, groupExecutionFlow } from "../domain/executionFlow";
import type { ExecutionFlow, FlowNode, FlowRegion } from "../domain/method";
import type { MethodGraph, MethodNode, DiffGraph, DiffChange } from "../domain/method";
import { computeLayeredLayout, computeCompoundFlowLayout, relationshipId, estimateNodeSize, positionWithinParent, type GraphLayout, type NodeSize } from "./positioning";
export type { NodeSize } from "./positioning";

export interface MethodNodeData extends Record<string, unknown> {
  method: MethodNode;
  classColor?: string;
  diffChange?: DiffChange;
  affected?: boolean;
  /**
   * Visual role used by `MethodNode.tsx` to style the node.
   * - `default`    : outside the selection's impact tree (dimmed on select)
   * - `selected`   : the currently-selected node
   * - `caller`     : calls the selected node, directly or transitively
   *                  (impact chain toward the left-most entry points)
   * - `callee`     : directly called by the selected node
   */
  role: "default" | "selected" | "caller" | "callee";
}

export type NodeRole = MethodNodeData["role"];

export type RFMethodNode = Node<MethodNodeData>;
export type RFCallEdge = Edge;

/**
 * Edge styling per role. React Flow (v11) applies `edge.style` to the edge
 * path, so role-based highlighting lives here rather than in fragile
 * `[data-role]` CSS attribute selectors.
 */
const EDGE_STYLE: Record<NodeRole, CSSProperties> = {
  default: { stroke: "var(--border)", strokeWidth: 1.5, opacity: 0.4 },
  selected: { stroke: "var(--accent)", strokeWidth: 2.5, opacity: 1 },
  caller: { stroke: "var(--accent-caller)", strokeWidth: 2, opacity: 1 },
  callee: { stroke: "var(--accent-callee)", strokeWidth: 2, opacity: 1 },
};

/** Opacity applied to nodes/edges outside the selection's impact tree. */
export const DIMMED_NODE_OPACITY = 0.25;
const DIMMED_EDGE_STYLE: CSSProperties = {
  stroke: "var(--border)",
  strokeWidth: 1.5,
  opacity: 0.15,
};

interface ClassNode {
  id: string;
  displayName: string;
  methods: MethodNode[];
}

export interface ClassTreeItem {
  id: string;
  displayName: string;
  methods: MethodNode[];
}

function extractShortClassName(fullyQualifiedName: string): string {
  const parts = fullyQualifiedName.split(".");
  return parts[parts.length - 1] || fullyQualifiedName;
}

function groupByClass(graph: MethodGraph): Map<string, ClassNode> {
  const classes = new Map<string, ClassNode>();
  for (const method of Object.values(graph.methods)) {
    const classId = method.containing_type;
    if (!classes.has(classId)) {
      classes.set(classId, {
        id: classId,
        displayName: extractShortClassName(classId),
        methods: [],
      });
    }
    classes.get(classId)!.methods.push(method);
  }
  for (const cls of classes.values()) {
    cls.methods.sort((a, b) => a.location.start_line - b.location.start_line);
  }
  return classes;
}

function buildClassDependencyGraph(
  classes: Map<string, ClassNode>,
  graph: MethodGraph,
): { nodes: Map<string, ClassNode>; edges: Set<string> } {
  const edges = new Set<string>();
  for (const edge of graph.edges) {
    const sourceMethod = graph.methods[edge.source];
    const targetMethod = graph.methods[edge.target];
    if (!sourceMethod || !targetMethod) continue;

    const sourceClass = sourceMethod.containing_type;
    const targetClass = targetMethod.containing_type;
    if (sourceClass !== targetClass) {
      edges.add(`${sourceClass}->${targetClass}`);
    }
  }
  return { nodes: classes, edges };
}

function topologicalSort(depGraph: {
  nodes: Map<string, ClassNode>;
  edges: Set<string>;
}): ClassNode[] {
  const { nodes, edges } = depGraph;
  const inDegree = new Map<string, number>();
  const adjList = new Map<string, string[]>();

  for (const [id] of nodes) {
    inDegree.set(id, 0);
    adjList.set(id, []);
  }
  for (const edge of edges) {
    const [src, tgt] = edge.split("->");
    if (!adjList.has(src) || !adjList.has(tgt)) continue;
    adjList.get(src)!.push(tgt);
    inDegree.set(tgt, (inDegree.get(tgt) ?? 0) + 1);
  }

  const queue = [...nodes.keys()].filter((id) => inDegree.get(id) === 0);
  const result: ClassNode[] = [];

  while (queue.length) {
    const id = queue.shift()!;
    result.push(nodes.get(id)!);
    for (const neighbor of adjList.get(id)!) {
      const deg = inDegree.get(neighbor)! - 1;
      inDegree.set(neighbor, deg);
      if (deg === 0) queue.push(neighbor);
    }
  }

  for (const [id] of nodes) {
    const cls = nodes.get(id)!;
    if (!result.includes(cls)) result.push(cls);
  }
  return result;
}

/** Explorer ordering is independent of graph coordinates. */
export function orderedClasses(graph: MethodGraph): ClassTreeItem[] {
  const classes = groupByClass(graph);
  return topologicalSort(buildClassDependencyGraph(classes, graph)).map(
    ({ id, displayName, methods }) => ({ id, displayName, methods }),
  );
}

// A consistent type colour helps recognise classmates across different columns.
function classColor(type: string): string {
  let hash = 0;
  for (const character of type) hash = (hash * 31 + character.charCodeAt(0)) | 0;
  return `hsl(${((hash % 360) + 360) % 360}, 50%, 60%)`;
}

// Convert the computed layout into cards; measured sizes refine the first paint.
export function toReactFlowNodes(
  graph: MethodGraph,
  sizes?: Map<string, NodeSize>,
  layout?: GraphLayout,
): RFMethodNode[] {
  const { positions } = layout ?? computeLayeredLayout(graph, id => sizes?.get(id) ?? estimateNodeSize(graph.methods[id]));

  return Object.values(graph.methods).map((method) => {
    return {
      id: method.id,
      type: "method",
      position: positions.get(method.id) ?? { x: 0, y: 0 },
      data: { method, role: "default", classColor: classColor(method.containing_type) },
    };
  });
}

export function toReactFlowEdges(graph: MethodGraph, layout?: GraphLayout): RFCallEdge[] {
  return graph.edges.map((edge) => ({
    id: relationshipId(edge.source, edge.target, edge.kind),
    source: edge.source,
    target: edge.target,
    type: layout ? "layered" : "smoothstep",
    animated: false,
    style: { ...EDGE_STYLE.default, ...(edge.kind === "calls" ? {} : { strokeDasharray: "5 4" }) },
    label: edge.kind === "calls" ? undefined : edge.kind,
    labelStyle: { fill: "var(--fg-muted)", fontSize: 10 },
    labelBgStyle: { fill: "var(--bg)" },
    data: { role: "default", kind: edge.kind, points: layout?.routes.get(relationshipId(edge.source, edge.target, edge.kind)) },
  }));
}

/**
 * Given a selected method, return new nodes/edges where the selection's
 * impact tree is highlighted and unrelated nodes/edges are de-emphasized.
 *
 * - Callees: direct callees only (unchanged behavior).
 * - Callers: the full recursive chain toward the left-most entry points,
 *   so the potential impact of changing the selected method is visible.
 * - Unrelated nodes/edges get reduced opacity to emphasize the tree.
 *
 * This is the only place selection logic lives; React Flow components
 * just render whatever role they get.
 */
export function applySelection(
  nodes: RFMethodNode[],
  edges: RFCallEdge[],
  selectedId: string | null,
  graph: MethodGraph,
): { nodes: RFMethodNode[]; edges: RFCallEdge[] } {
  if (!selectedId) {
    return { nodes, edges };
  }
  // Recursive impact chain upstream; direct neighbors downstream.
  const callerIds = new Set(
    graphOps.ancestorsOf(graph, selectedId).map((m) => m.id),
  );
  const calleeIds = new Set(
    graphOps.calleesOf(graph, selectedId).map((m) => m.id),
  );
  // Every node that can reach the selection (plus the selection itself)
  // marks the upstream chain; edges inside that set are impact edges.
  const upstream = new Set([selectedId, ...callerIds]);

  const nextNodes = nodes.map((n) => {
    let role: NodeRole = "default";
    if (n.id === selectedId) role = "selected";
    else if (callerIds.has(n.id)) role = "caller";
    else if (calleeIds.has(n.id)) role = "callee";
    const dimmed = role === "default";
    return {
      ...n,
      data: { ...n.data, role },
      style: dimmed ? { opacity: DIMMED_NODE_OPACITY } : { opacity: 1 },
    };
  });

  const nextEdges = edges.map((e) => {
    let role: NodeRole = "default";
    if (upstream.has(e.target) && callerIds.has(e.source)) {
      role = "caller";
    } else if (e.source === selectedId && calleeIds.has(e.target)) {
      role = "callee";
    }
    return {
      ...e,
      data: { ...(e.data ?? {}), role },
      style: { ...(role === "default" ? DIMMED_EDGE_STYLE : EDGE_STYLE[role]),
        ...(e.data?.kind === "calls" ? {} : { strokeDasharray: "5 4" }) },
    };
  });

  return { nodes: nextNodes, edges: nextEdges };
}

export const FLOW_COLORS = GRAPH_COLORS.flow;

export interface FlowNodeData extends Record<string, unknown> {
  node: FlowNode;
  region?: FlowRegion;
  outcome?: "true" | "false";
  canNavigate: boolean;
  onNavigate: (id: string) => void;
}

export function toExecutionFlow(flow: ExecutionFlow, canNavigate: boolean, onNavigate: (id: string) => void) {
  const grouped = groupExecutionFlow(flow);
  const hierarchy = executionHierarchy(grouped);
  const layout = computeCompoundFlowLayout(grouped, hierarchy);
  const loopIds = new Set(grouped.nodes.filter(node => node.kind === "loop").map(node => node.id));
  const depth = (id: string): number => { const parent = hierarchy.parents.get(id); return parent ? depth(parent) + 1 : 0; };
  const nodes: Node<FlowNodeData>[] = hierarchy.regions.slice().sort((a, b) => depth(a.id) - depth(b.id)).map(region => ({
    id: region.id, type: "executionGroup", parentNode: hierarchy.parents.get(region.id),
    position: positionWithinParent(layout.positions, region.id, hierarchy.parents.get(region.id)),
    data: { node: { id: region.id, kind: "code", label: region.label, location: region.location, calls: [] }, region, canNavigate, onNavigate },
    style: layout.sizes.get(region.id), draggable: false, zIndex: 0,
    ariaLabel: `${region.kind}: ${region.label}`,
  }));
  for (const node of grouped.nodes) {
    const incoming = grouped.edges.filter(edge => edge.target === node.id && edge.kind !== "exception");
    const outcome = incoming.length && incoming.every(edge => edge.kind === "true" && !loopIds.has(edge.source)) ? "true"
      : incoming.length && incoming.every(edge => edge.kind === "false" && !loopIds.has(edge.source)) ? "false" : undefined;
    nodes.push({ id: node.id, type: "execution", parentNode: hierarchy.owners.get(node.id),
      position: positionWithinParent(layout.positions, node.id, hierarchy.owners.get(node.id)),
      data: { node, outcome, canNavigate, onNavigate }, style: layout.sizes.get(node.id), draggable: false, zIndex: 1,
      ariaLabel: `${node.kind}: ${node.label}`,
    });
  }
  const edges: Edge[] = grouped.edges.map(edge => {
    const loop = loopIds.has(edge.source) && (edge.kind === "true" || edge.kind === "false");
    const color = loop ? FLOW_COLORS.normal : edge.kind === "true" ? FLOW_COLORS.true
      : edge.kind === "false" ? FLOW_COLORS.false : edge.kind === "exception" ? FLOW_COLORS.exception : FLOW_COLORS.normal;
    const label = loop ? "" : edge.kind === "true" || edge.kind === "false" ? edge.kind : edge.label;
    return { ...edge, type: "execution", markerEnd: { type: "arrowclosed" as MarkerType, color },
      ariaLabel: label || (layout.backEdges.has(edge.id) ? "Repeat loop" : "Continue"), label,
      data: { points: layout.routes.get(edge.id), color }, zIndex: 2,
      style: { stroke: color, strokeWidth: 1.5, strokeDasharray: edge.kind === "exception" || layout.backEdges.has(edge.id) ? "5 4" : undefined },
    };
  });
  return { nodes, edges };
}

// Impact colors describe project changes, independently of the selected node.
export function applyDiff(nodes: RFMethodNode[], edges: RFCallEdge[], diff: DiffGraph) {
  const affected = new Set(diff.affected_ids);
  return {
    nodes: nodes.map(node => {
      const change = diff.node_changes[node.id], caller = !change && affected.has(node.id);
      return { ...node,
        data: { ...node.data, diffChange: change, affected: caller,
          role: node.data.role === "selected" ? "selected" as const : "default" as const,
          classColor: change ? GRAPH_COLORS.changed : caller ? GRAPH_COLORS.affectedCaller : GRAPH_COLORS.neutralType },
        style: { ...node.style, opacity: change || caller || node.data.role === "selected" ? 1 : 0.5 },
      };
    }),
    // Keep calls, implementations, and dispatch exactly as styled in Default view.
    edges,
  };
}
