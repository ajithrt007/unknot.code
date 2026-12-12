export type Point = [line: number, character: number];
export type SourceRange = [start: Point, end: Point];

export interface SymbolNode {
  id: string;
  uri: string;
  file: string;
  name: string;
  detail: string;
  range: SourceRange;
  selection: SourceRange;
}

export interface CallEdge {
  source: string;
  target: string;
  sites: SourceRange[];
}

export interface CallGraph {
  focusId: string;
  nodes: SymbolNode[];
  edges: CallEdge[];
  limited: boolean;
}

export type HostMessage =
  | { type: "graph"; graph: CallGraph; pending: boolean; notice?: string }
  | { type: "loading" }
  | { type: "status"; text: string };

export type GraphMessage =
  | { type: "ready" | "retry" | "pan" }
  | { type: "openNode"; id: string };
