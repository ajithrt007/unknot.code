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
  fully_qualified_name: string;
  display_name: string;
  containing_type: string;
  file_path: string;
  location: SourceLocation;
}

export type RelationshipKind = "calls";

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

// --- Wire DTOs (what RoslynBridge prints to stdout) ---

interface MethodNodeDto {
  id: string;
  name: string;
  fully_qualified_name: string;
  display_name: string;
  containing_type: string;
  file_path: string;
  location: {
    file_path: string;
    start_line?: number;
    start_column?: number;
    end_line?: number;
    end_column?: number;
  };
}

interface CallEdgeDto {
  source: string;
  target: string;
  kind?: string;
}

interface AnalysisDoc {
  error?: string;
  methods?: MethodNodeDto[];
  edges?: CallEdgeDto[];
}

export function dtoToGraph(json: string): MethodGraph {
  const doc = JSON.parse(json) as AnalysisDoc;
  if (doc.error) throw new Error(`managed helper reported error: ${doc.error}`);
  const methods: Record<string, MethodNode> = {};
  for (const m of doc.methods ?? []) {
    methods[m.id] = {
      id: m.id,
      name: m.name,
      fully_qualified_name: m.fully_qualified_name,
      display_name: m.display_name,
      containing_type: m.containing_type,
      file_path: m.file_path,
      location: {
        file_path: m.location.file_path,
        start_line: m.location.start_line ?? 0,
        start_column: m.location.start_column ?? 0,
        end_line: m.location.end_line ?? 0,
        end_column: m.location.end_column ?? 0,
      },
    };
  }
  const seen = new Set<string>();
  const edges: CallRelationship[] = [];
  for (const e of doc.edges ?? []) {
    const key = `${e.source}\0${e.target}`;
    if (seen.has(key)) continue;
    seen.add(key);
    edges.push({ source: e.source, target: e.target, kind: "calls" });
  }
  return { methods, edges };
}

export function mergeInto(out: MethodGraph, incoming: MethodGraph): void {
  for (const [id, node] of Object.entries(incoming.methods)) {
    if (!out.methods[id]) out.methods[id] = node;
  }
  const seen = new Set(out.edges.map((e) => `${e.source}\0${e.target}`));
  for (const e of incoming.edges) {
    const key = `${e.source}\0${e.target}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.edges.push(e);
    }
  }
}

export function callersOf(graph: MethodGraph, id: string): MethodNode[] {
  return graph.edges
    .filter((e) => e.target === id)
    .map((e) => graph.methods[e.source])
    .filter(Boolean)
    .sort((a, b) => a.display_name.localeCompare(b.display_name));
}

export function calleesOf(graph: MethodGraph, id: string): MethodNode[] {
  return graph.edges
    .filter((e) => e.source === id)
    .map((e) => graph.methods[e.target])
    .filter(Boolean)
    .sort((a, b) => a.display_name.localeCompare(b.display_name));
}
