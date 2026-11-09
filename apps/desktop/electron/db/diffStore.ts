import type Database from "better-sqlite3";
import type { CallRelationship, DiffGraph, MethodNode, MethodSource } from "../types";
import type { IndexEvent } from "../workerProtocol";
import { active, GraphStore } from "./graphStore";

type Row = { id: string; data: string; source_text: string; file_path: string };
const edgeId = (e: CallRelationship) => JSON.stringify([e.source, e.target, e.kind]);
const text = (value: string) => value.replace(/\r\n?/g, "\n");

export class DiffStore {
  constructor(private sqlite: Database.Database, private graph: GraphStore) {
    // TEMP belongs to this connection, so it cannot survive an app restart.
    sqlite.exec(`CREATE TEMP TABLE baseline_nodes(project TEXT, baseline TEXT, id TEXT, data TEXT, source_text TEXT, file_path TEXT, PRIMARY KEY(project,baseline,id));
      CREATE TEMP TABLE baseline_edges(project TEXT, baseline TEXT, source TEXT, target TEXT, kind TEXT, PRIMARY KEY(project,baseline,source,target,kind));`);
  }
  clear(project: string, keep?: string): void {
    this.sqlite.transaction(() => {
      for (const table of ["baseline_nodes", "baseline_edges"]) {
        if (keep) this.sqlite.prepare(`DELETE FROM ${table} WHERE project=? AND baseline<>?`).run(project, keep);
        else this.sqlite.prepare(`DELETE FROM ${table} WHERE project=?`).run(project);
      }
    })();
  }
  discard(project: string, baseline: string): void {
    for (const table of ["baseline_nodes", "baseline_edges"])
      this.sqlite.prepare(`DELETE FROM ${table} WHERE project=? AND baseline=?`).run(project, baseline);
  }
  ingest(project: string, baseline: string, event: IndexEvent): void {
    this.sqlite.transaction(() => {
      if (event.type === "node_batch") {
        const insert = this.sqlite.prepare("INSERT OR REPLACE INTO baseline_nodes VALUES (?,?,?,?,?,?)");
        for (const node of event.items) {
          const data: MethodNode = { id: node.id, name: node.name, arguments: node.arguments, signature: node.signature, display_name: node.display_name,
            fully_qualified_name: node.fully_qualified_name, containing_type: node.containing_type, file_path: node.file_path, location: node.location };
          insert.run(project, baseline, node.id, JSON.stringify(data), node.source_text, node.file_path);
        }
      } else if (event.type === "edge_batch") {
        const insert = this.sqlite.prepare("INSERT OR IGNORE INTO baseline_edges VALUES (?,?,?,?,?)");
        for (const edge of event.items) insert.run(project, baseline, edge.source, edge.target, edge.kind);
      }
    })();
  }
  source(project: string, baseline: string, displayId: string): MethodSource {
    const prefix = `baseline:${baseline}:`;
    if (!displayId.startsWith(prefix)) throw new Error("Historical selection is outdated.");
    const row = this.sqlite.prepare("SELECT data,source_text FROM baseline_nodes WHERE project=? AND baseline=? AND id=?")
      .get(project, baseline, displayId.slice(prefix.length)) as Row | undefined;
    if (!row) throw new Error("Historical method no longer available.");
    return { code: row.source_text, start_line: (JSON.parse(row.data) as MethodNode).location.start_line, version: baseline };
  }
  methodSource(project: string, baseline: string, id: string): {
    original: MethodSource | null; modified: MethodSource | null; original_path: string | null; modified_path: string | null;
  } {
    const prefix = `baseline:${baseline}:`;
    const historical = id.startsWith(prefix);
    if (id.startsWith("baseline:") && !historical) throw new Error("Historical selection is outdated.");
    const symbol = historical ? id.slice(prefix.length) : id;
    const before = this.sqlite.prepare("SELECT data,source_text,file_path FROM baseline_nodes WHERE project=? AND baseline=? AND id=?")
      .get(project, baseline, symbol) as Row | undefined;
    const after = historical ? undefined : this.sqlite.prepare(`${active} SELECT data,source_text,file_path FROM n WHERE id=@id`)
      .get({ project, id: symbol }) as Row | undefined;
    if (!before && !after) throw new Error("Method no longer available in this comparison.");
    const source = (row: Row | undefined, version: string): MethodSource | null => row ? {
      code: row.source_text, start_line: (JSON.parse(row.data) as MethodNode).location.start_line, version,
    } : null;
    // Both sides are indexed snapshots; newer live edits must not enter an older comparison.
    return { original: source(before, baseline), modified: source(after, this.graph.state(project).revision),
      original_path: before?.file_path ?? null, modified_path: after?.file_path ?? null };
  }
  compare(project: string, baseline: string, sha: string | null, comparison: string, selected?: string | null, allowedFiles?: string[]): DiffGraph {
    const allowed = allowedFiles ? new Set(allowedFiles) : null;
    const current = this.sqlite.prepare(`${active} SELECT id,data,source_text,file_path FROM n`).all({ project }) as Row[];
    const old = this.sqlite.prepare("SELECT id,data,source_text,file_path FROM baseline_nodes WHERE project=? AND baseline=?").all(project, baseline) as Row[];
    const nowNodes = new Map(current.map(n => [n.id, n]));
    const oldNodes = new Map(old.map(n => [n.id, n]));
    const nowEdges = (this.sqlite.prepare(`${active} SELECT DISTINCT source,target,kind FROM e`).all({ project }) as CallRelationship[]).filter(edge => nowNodes.has(edge.source) && nowNodes.has(edge.target));
    const oldEdges = this.sqlite.prepare("SELECT source,target,kind FROM baseline_edges WHERE project=? AND baseline=?").all(project, baseline) as CallRelationship[];
    const nowSet = new Set(nowEdges.map(edgeId)); const oldSet = new Set(oldEdges.map(edgeId));
    const result: DiffGraph = { graph: { methods: {}, edges: [] }, node_changes: {}, edge_changes: {}, affected_ids: [],
      counts: { added: 0, modified: 0, removed: 0 }, baseline_sha: sha, revision: this.graph.state(project).revision, comparison_id: comparison };
    const displayId = (id: string) => nowNodes.has(id) ? id : `baseline:${baseline}:${id}`;
    const changedRelationships = new Set<string>();
    for (const edge of nowEdges) if (!oldSet.has(edgeId(edge))) changedRelationships.add(edge.source);
    for (const edge of oldEdges) if (!nowSet.has(edgeId(edge))) changedRelationships.add(edge.source);
    for (const row of current) {
      if (allowed && !allowed.has(row.file_path) && !oldNodes.has(row.id)) continue;
      const before = oldNodes.get(row.id);
      if (!before) result.node_changes[row.id] = "added";
      else if (text(row.source_text) !== text(before.source_text) || row.file_path !== before.file_path || changedRelationships.has(row.id))
        result.node_changes[row.id] = "modified";
    }
    for (const row of old) if (!nowNodes.has(row.id)) result.node_changes[displayId(row.id)] = "removed";
    for (const change of Object.values(result.node_changes)) result.counts[change]++;
    const union = new Map<string, CallRelationship>();
    const parents = new Map<string, string[]>();
    for (const edge of [...nowEdges, ...oldEdges]) {
      const mapped = { ...edge, source: displayId(edge.source), target: displayId(edge.target) };
      if (!nowNodes.has(edge.source) && !oldNodes.has(edge.source) || !nowNodes.has(edge.target) && !oldNodes.has(edge.target))
        throw new Error("Baseline contains relationships with unavailable endpoints.");
      union.set(edgeId(mapped), mapped);
    }
    for (const edge of union.values()) {
      const list = parents.get(edge.target) ?? []; list.push(edge.source); parents.set(edge.target, list);
    }
    // Traverse old and current callers together so removed methods retain their impact.
    const visible = new Set(Object.keys(result.node_changes));
    const queue = [...visible];
    for (let i = 0; i < queue.length; i++) for (const parent of parents.get(queue[i]) ?? []) {
      if (!visible.has(parent)) { visible.add(parent); queue.push(parent); }
    }
    result.affected_ids = [...visible].filter(id => !result.node_changes[id]);
    if (selected && nowNodes.has(selected)) {
      const context = this.graph.focus(project, selected);
      for (const id of Object.keys(context.methods)) visible.add(id);
    }
    for (const row of [...old, ...current]) {
      const id = displayId(row.id);
      if (visible.has(id)) {
        const node = JSON.parse(row.data) as MethodNode;
        // Source, execution flow, and editor metadata stay in storage.
        result.graph.methods[id] = { id, name: node.name, arguments: node.arguments, signature: node.signature, display_name: node.display_name,
          fully_qualified_name: node.fully_qualified_name, containing_type: node.containing_type, file_path: node.file_path, location: node.location };
      }
    }
    for (const edge of union.values()) if (visible.has(edge.source) && visible.has(edge.target)) result.graph.edges.push(edge);
    for (const edge of nowEdges) if (!oldSet.has(edgeId(edge))) result.edge_changes[edgeId({ ...edge, source: displayId(edge.source), target: displayId(edge.target) })] = "added";
    for (const edge of oldEdges) if (!nowSet.has(edgeId(edge))) result.edge_changes[edgeId({ ...edge, source: displayId(edge.source), target: displayId(edge.target) })] = "removed";
    return result;
  }
}
