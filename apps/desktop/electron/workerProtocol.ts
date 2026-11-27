import type { MethodNode, CallRelationship, EditorMetadata, ExecutionFlow, AnalysisWarning } from "./types";

export interface IndexRequest {
  version: 1;
  type: "index";
  request_id: string;
  project_id: string;
  root_path: string;
  // Original project path used to locate its interpreter for exported Git baselines.
  interpreter_root?: string;
  // Index every project scope instead of only affected scopes.
  full_index: boolean;
  changed_paths: string[];
  change_seq: number;
}
export interface IndexedNode extends MethodNode {
  kind: string;
  language: string;
  source_text: string;
  editor_metadata?: EditorMetadata;
  execution_flow?: ExecutionFlow;
}
export type IndexEvent =
  | ({ version: 1; type: "warning"; request_id: string; project_id: string } & AnalysisWarning)
  | { version: 1; type: "ready"; sdk: string; framework: string }
  | { version: 1; type: "index_started"; request_id: string; project_id: string; affected_scopes: string[]; all_scopes: string[]; watch_roots: string[] }
  | { version: 1; type: "node_batch"; request_id: string; project_id: string; scope_key: string; items: IndexedNode[] }
  | { version: 1; type: "edge_batch"; request_id: string; project_id: string; scope_key: string; items: CallRelationship[] }
  | { version: 1; type: "progress"; request_id: string; project_id: string; stage: string; detail: string }
  | { version: 1; type: "index_complete"; request_id: string; project_id: string; change_seq: number; nodes: number; edges: number }
  | { version: 1; type: "error"; request_id?: string; project_id?: string; code: string; message: string };
