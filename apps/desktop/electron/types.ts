// Shared domain types for the Electron main process.
// Mirrors the RoslynBridge wire format (`packages/roslyn-bridge`).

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
  fully_qualified_name: string;
  display_name: string;
  containing_type: string;
  file_path: string;
  location: SourceLocation;
}

export type RelationshipKind = "calls" | "implements" | "dispatches";

export interface CallRelationship {
  source: string;
  target: string;
  kind: RelationshipKind;
}

export interface MethodGraph {
  methods: Record<string, MethodNode>;
  edges: CallRelationship[];
}

export interface LoadedGraph {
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

export interface MethodSource {
  code: string;
  start_line: number;
  version: string;
}

export interface SearchMatch {
  method: MethodNode;
  line_number: number;
  line_text: string;
}

export interface LoadProgress {
  target: string;
  stage: string;
  detail: string;
  current: number;
  total: number;
}
