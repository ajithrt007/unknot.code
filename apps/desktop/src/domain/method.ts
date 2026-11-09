// Frontend-side mirror of the backend domain types. These shapes are
// produced by the Electron IPC layer and are the *only* types that
// components should consume directly. Any React Flow-specific shapes
// are derived from these in the `graph/adapter` module.

export interface SourceLocation {
  file_path: string;
  start_line: number;
  start_column: number;
  end_line: number;
  end_column: number;
}

export interface MethodNode {
  id: string;
  name: string;
  /** Parameter types enclosed in parentheses, for example "(int, string)". */
  arguments: string;
  /** Display signature with parameter types and names; older indexes use arguments. */
  signature?: string;
  fully_qualified_name: string;
  display_name: string;
  containing_type: string;
  file_path: string;
  location: SourceLocation;
}

export type RelationshipKind = "calls" | "implements" | "dispatches";

/** Compact graph label from the separate fields supplied by storage. */
export function methodLabel(method: MethodNode): string {
  return method.signature ?? `${method.name}${method.arguments}`;
}

export interface CallRelationship {
  source: string;
  target: string;
  kind: RelationshipKind;
}

export interface MethodGraph {
  methods: Record<string, MethodNode>;
  edges: CallRelationship[];
}

export interface AnalysisWarning { code: string; message: string; file_path: string }

export interface LoadedGraph {
  warnings?: AnalysisWarning[];
  project_id: string;
  source_path: string;
  graph: MethodGraph;
  revision: string;
  status: string;
  error: string | null;
}

export interface ProjectSummary {
  id: string;
  path: string;
  display_name: string;
  last_opened_at: number;
}

/** One-based UTF-16 file coordinates, with an exclusive end. */
export interface EditorRange {
  start_line: number;
  start_column: number;
  end_line: number;
  end_column: number;
}

export type SemanticKind = "class" | "interface" | "struct" | "enum" | "typeParameter" | "method" | "property" | "field" | "parameter" | "variable" | "namespace" | "enumMember";

export interface EditorMetadata {
  version: 1;
  tokens: (EditorRange & { kind: SemanticKind })[];
  references: (EditorRange & { target_id: string })[];
}

export interface MethodSource {
  code: string;
  start_line: number;
  version: string;
  editor_metadata?: EditorMetadata;
}

/** Declaration snapshots belonging to one completed Git comparison. */
export interface MethodDiffSource {
  comparison_id: string;
  baseline_sha: string | null;
  change: DiffChange;
  original: MethodSource | null;
  modified: MethodSource | null;
  original_path: string | null;
  modified_path: string | null;
}

export interface SearchMatch {
  method: MethodNode;
  line_number: number;
  line_text: string;
}

// These helpers only style the already-queried focus slice; SQLite owns traversal.
export const graphOps = {
  calleesOf(graph: MethodGraph, sourceId: string): MethodNode[] {
    return graph.edges.filter(edge => edge.source === sourceId)
      .map(edge => graph.methods[edge.target]).filter(Boolean);
  },
  ancestorsOf(graph: MethodGraph, targetId: string): MethodNode[] {
    const parents = new Map<string, string[]>();
    for (const edge of graph.edges) {
      const list = parents.get(edge.target) ?? [];
      list.push(edge.source); parents.set(edge.target, list);
    }
    const seen = new Set([targetId]);
    const queue = [...(parents.get(targetId) ?? [])];
    const nodes: MethodNode[] = [];
    for (let i = 0; i < queue.length; i++) {
      const id = queue[i];
      if (seen.has(id)) continue;
      seen.add(id);
      if (graph.methods[id]) nodes.push(graph.methods[id]);
      queue.push(...(parents.get(id) ?? []));
    }
    return nodes;
  },
};

/**
 * Deterministic method order: alphabetical by method name
 * (`OrderService.GetOrder(int)` sorts under "GetOrder"), then display
 * name, then id. Shared by root ordering and the graph layout so the
 * "top-most" node is the same everywhere.
 */
export function compareMethodOrder(a: MethodNode, b: MethodNode): number {
  const byName = (a.name || a.id).toLowerCase().localeCompare(
    (b.name || b.id).toLowerCase(),
  );
  if (byName !== 0) return byName;
  const byDisplay = (a.display_name || "")
    .toLowerCase()
    .localeCompare((b.display_name || "").toLowerCase());
  return byDisplay !== 0 ? byDisplay : a.id.localeCompare(b.id);
}

export type WorkspaceView = "default" | "diff-uncommitted" | "diff-branch" | "execution";
export interface GitBranch { ref: string; name: string; group: string; upstream: string | null; oid: string }
export interface GitContext {
  root: string; branch: string | null; head: string | null; branches: GitBranch[]; operation: string | null;
}
export interface RepositoryStatus {
  project_id: string; context: GitContext | null; switching: boolean; refreshing: boolean; error?: string; unavailable?: string;
}
export type DiffChange = "added" | "modified" | "removed";
export interface DiffGraph {
  warnings?: AnalysisWarning[];
  graph: MethodGraph;
  node_changes: Record<string, DiffChange>;
  edge_changes: Record<string, "added" | "removed">;
  affected_ids: string[];
  counts: { added: number; modified: number; removed: number };
  baseline_sha: string | null; revision: string; comparison_id: string;
}
export interface DiffStatus {
  project_id: string; comparison_id: string; status: "idle" | "updating" | "ready" | "error";
  result?: DiffGraph; error?: string;
}
export interface DiffRequest { mode: "uncommitted" | "branch"; target_ref?: string }

export interface ExplanationRequest {
  request_id: string;
  project_id: string;
  id: string;
  revision: string;
  source_version: string;
}

/** One-based file coordinates, with an exclusive end column. */
export interface ExplanationSelection {
  start_line: number;
  start_column: number;
  end_line: number;
  end_column: number;
}

export interface SelectionExplanationRequest extends ExplanationRequest {
  selection: ExplanationSelection;
}

export type ExplanationErrorCode = "disabled" | "setup" | "stale" | "context_too_large" | "cancelled" | "timeout" | "runtime" | "invalid_output";
export type ExplanationResult =
  | { request_id: string; lines: [string, string] }
  | { request_id: string; error: { code: ExplanationErrorCode; message: string } };
export interface ExplanationStatus {
  enabled: boolean;
  error: string | null;
  ready?: boolean;
}

export interface AISetupState {
  revision: number;
  enabled: boolean;
  status: "disabled" | "checking" | "downloading" | "verifying" | "extracting" | "ready" | "stopping" | "removing" | "error";
  component: "runtime" | "model" | null;
  received_bytes: number;
  total_bytes: number | null;
  installed_bytes: number;
  required_free_bytes: number;
  available_bytes: number | null;
  error: string | null;
}

export interface AppSettings {
  ai_features_enabled: boolean;
}

export type AppUpdateStatus = "disabled" | "idle" | "checking" | "up-to-date" | "available" | "downloading" | "downloaded" | "error";
export interface AppUpdateState {
  status: AppUpdateStatus;
  app_version: string;
  version?: string;
  notes?: string;
  progress?: number;
  error?: string;
  message?: string;
}

/** Static control flow for one method. Source coordinates are one-based UTF-16. */
export interface ExecutionFlow {
  version: 1;
  status: "available" | "empty" | "unsupported";
  message?: string | null;
  nodes: FlowNode[];
  edges: FlowEdge[];
  loops?: FlowLoop[];
  regions?: FlowRegion[];
}
export interface FlowRegion {
  id: string;
  kind: "loop" | "try_catch" | "try" | "catch" | "finally";
  label: string;
  location: SourceLocation;
  node_ids: string[];
}
export interface FlowLoop {
  id: string;
  code: string;
  location: SourceLocation;
  node_ids: string[];
}
export interface FlowNode {
  id: string;
  kind: "entry" | "exit" | "condition" | "loop" | "switch_case" | "code" | "statements" | "call" | "return" | "throw" | "merge";
  label: string;
  location?: SourceLocation | null;
  calls: { label: string; target_id: string }[];
}
export interface FlowEdge {
  id: string;
  source: string;
  target: string;
  label: string;
  kind: "next" | "true" | "false" | "exception";
}
export interface MethodFlow {
  method_id: string;
  revision: string;
  source_text: string;
  location: SourceLocation;
  flow: ExecutionFlow | null;
}
