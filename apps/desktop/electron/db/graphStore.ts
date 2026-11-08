import type Database from "better-sqlite3";
import type { MethodGraph, MethodNode, SearchMatch, EditorMetadata, MethodFlow } from "../types";
import type { IndexEvent, IndexedNode } from "../workerProtocol";
import { FocusGraphCache } from "./focusGraphCache";

type Scopes = Record<string, string>;
interface ProjectIndex { active_scopes: string; index_status: string; last_error: string | null }

// json_each expands generic scope->revision metadata without additional tables.
export const active = `WITH active AS (SELECT s.key scope_key, s.value revision
  FROM projects p, json_each(p.active_scopes) s WHERE p.id = @project),
  n AS (SELECT n.* FROM nodes n JOIN active a USING(scope_key, revision) WHERE n.project_id = @project),
  e AS (SELECT e.* FROM edges e JOIN active a USING(scope_key, revision) WHERE e.project_id = @project)`;

// Editor metadata stays in storage and source responses, never graph/search payloads.
function publicNode(data: string): MethodNode {
  const { editor_metadata: _metadata, execution_flow: _flow, ...node } = JSON.parse(data);
  return node;
}

export class GraphStore {
  private focusCache: FocusGraphCache;
  constructor(private sqlite: Database.Database, focusCacheCapacity = 50) {
    this.focusCache = new FocusGraphCache(focusCacheCapacity);
  }

  clearFocusCache(project?: string): void { this.focusCache.clear(project); }

  cleanup(): void {
    this.sqlite.transaction(() => {
      for (const table of ["nodes", "edges"]) this.sqlite.exec(`DELETE FROM ${table} WHERE NOT EXISTS
        (SELECT 1 FROM projects p, json_each(p.active_scopes) a WHERE p.id = ${table}.project_id AND a.key = ${table}.scope_key AND a.value = ${table}.revision)`);
      this.sqlite.exec("UPDATE projects SET index_status = 'idle' WHERE index_status IN ('queued', 'indexing')");
    })();
    this.clearFocusCache();
  }
  state(project: string): { status: string; error: string | null; revision: string; indexed: boolean } {
    const row = this.sqlite.prepare("SELECT active_scopes, index_status, last_error FROM projects WHERE id = ?").get(project) as ProjectIndex | undefined;
    if (!row) throw new Error(`project not found: ${project}`);
    return { status: row.index_status, error: row.last_error, revision: row.active_scopes, indexed: Object.keys(JSON.parse(row.active_scopes)).length > 0 };
  }
  snapshot(project: string) {
    return this.sqlite.transaction(() => ({ graph: this.roots(project), ...this.state(project) }))();
  }
  status(project: string, status: string, error: string | null = null): void {
    this.sqlite.prepare("UPDATE projects SET index_status = ?, last_error = ? WHERE id = ?").run(status, error, project);
  }
  ingest(event: IndexEvent): void {
    if (event.type !== "node_batch" && event.type !== "edge_batch") return;
    this.sqlite.transaction(() => {
      if (event.type === "node_batch") {
        const insert = this.sqlite.prepare(`INSERT OR REPLACE INTO nodes
          (project_id,revision,scope_key,id,kind,language,name,arguments,display_name,containing_type,file_path,source_text,data)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`);
        for (const n of event.items) {
          this.validateNode(n);
          const { source_text, kind, language, ...node } = n;
          insert.run(event.project_id, event.request_id, event.scope_key, n.id, kind, language, n.name, n.arguments, n.display_name, n.containing_type, n.file_path, source_text, JSON.stringify(node));
        }
      } else {
        const insert = this.sqlite.prepare("INSERT OR IGNORE INTO edges (project_id,revision,scope_key,source,target,kind) VALUES (?,?,?,?,?,?)");
        for (const e of event.items) insert.run(event.project_id, event.request_id, event.scope_key, e.source, e.target, e.kind);
      }
    })();
  }
  private validateNode(n: IndexedNode): void {
    if (!n.id || !n.file_path || !n.location || typeof n.name !== "string" || typeof n.arguments !== "string" || typeof n.source_text !== "string") throw new Error("Invalid node in analyzer stream");
  }
  discard(project: string, revision: string): void {
    this.sqlite.transaction(() => {
      this.sqlite.prepare("DELETE FROM edges WHERE project_id = ? AND revision = ?").run(project, revision);
      this.sqlite.prepare("DELETE FROM nodes WHERE project_id = ? AND revision = ?").run(project, revision);
    })();
  }
  activate(project: string, revision: string, affected: string[], all: string[]): void {
    this.sqlite.transaction(() => {
      const state = this.state(project);
      const scopes: Scopes = JSON.parse(state.revision);
      for (const scope of Object.keys(scopes)) if (!all.includes(scope)) delete scopes[scope];
      for (const scope of affected) scopes[scope] = revision;
      this.sqlite.prepare("UPDATE projects SET active_scopes = ?, index_status = 'ready', last_error = NULL, last_indexed_at = ? WHERE id = ?").run(JSON.stringify(scopes), Math.floor(Date.now() / 1000), project);
      const invalid = this.sqlite.prepare(`${active} SELECT source FROM e WHERE NOT EXISTS (SELECT 1 FROM n WHERE n.id = e.source) OR NOT EXISTS (SELECT 1 FROM n WHERE n.id = e.target) LIMIT 1`).get({ project });
      if (invalid) throw new Error("Analyzer emitted an edge with a missing endpoint");
      for (const table of ["edges", "nodes"]) this.sqlite.prepare(`DELETE FROM ${table} WHERE project_id = @project AND NOT EXISTS
        (SELECT 1 FROM json_each(@scopes) a WHERE a.key = ${table}.scope_key AND a.value = ${table}.revision)`).run({ project, scopes: JSON.stringify(scopes) });
    })();
    // Invalidate only after committing. Failed/stale indexing keeps the active
    // graph intact. Queries and activation run serially in the database worker.
    this.clearFocusCache(project);
  }
  node(project: string, id: string): MethodNode {
    const row = this.sqlite.prepare(`${active} SELECT data FROM n WHERE id = @id LIMIT 1`).get({ project, id }) as { data: string } | undefined;
    if (!row) throw new Error(`method not found: ${id}`);
    return publicNode(row.data);
  }
  source(project: string, id: string): { method: MethodNode; text: string; editor_metadata?: EditorMetadata } {
    const row = this.sqlite.prepare(`${active} SELECT data,source_text FROM n WHERE id = @id LIMIT 1`).get({ project, id }) as { data: string; source_text: string } | undefined;
    if (!row) throw new Error(`method not found: ${id}`);
    return { method: publicNode(row.data), text: row.source_text, editor_metadata: JSON.parse(row.data).editor_metadata };
  }
  methodFlow(project: string, id: string, revision: string): MethodFlow {
    // All queries execute serially in the database worker, so this reads one active snapshot.
    if (this.state(project).revision !== revision) throw new Error("Analysis changed. Wait for the workspace to refresh.");
    const row = this.sqlite.prepare(`${active} SELECT data,source_text FROM n WHERE id = @id LIMIT 1`).get({ project, id }) as { data: string; source_text: string } | undefined;
    if (!row) throw new Error(`method not found: ${id}`);
    const node = JSON.parse(row.data);
    return { method_id: id, revision, source_text: row.source_text, location: node.location, flow: node.execution_flow?.version === 1 ? node.execution_flow : null };
  }
  roots(project: string): MethodGraph {
    const rows = this.sqlite.prepare(`${active} SELECT data FROM n WHERE NOT EXISTS (SELECT 1 FROM e WHERE e.target = n.id) ORDER BY name COLLATE NOCASE, display_name, id`).all({ project }) as { data: string }[];
    return { methods: Object.fromEntries(rows.map(r => { const n = publicNode(r.data); return [n.id, n]; })), edges: [] };
  }
  focus(project: string, id: string): MethodGraph {
    const revision = this.state(project).revision;
    const cached = this.focusCache.get(project, revision, id);
    if (cached) return cached;
    this.node(project, id);
    const cte = active.replace("WITH active", "WITH RECURSIVE active") + `,
      callers(id) AS (SELECT @id UNION SELECT e.source FROM e JOIN callers c ON e.target = c.id),
      visible(id) AS (SELECT id FROM callers UNION SELECT target FROM e WHERE source = @id)`;
    const rows = this.sqlite.prepare(`${cte} SELECT data FROM n JOIN visible USING(id)`).all({ project, id }) as { data: string }[];
    const edges = this.sqlite.prepare(`${cte} SELECT DISTINCT source,target,kind FROM e WHERE source IN (SELECT id FROM visible) AND target IN (SELECT id FROM visible)`).all({ project, id }) as MethodGraph["edges"];
    const graph = { methods: Object.fromEntries(rows.map(r => { const n = publicNode(r.data); return [n.id, n]; })), edges };
    this.focusCache.set(project, revision, id, graph);
    return graph;
  }
  classes(project: string): { id: string; name: string; count: number }[] {
    return this.sqlite.prepare(`${active} SELECT scope_key || ':' || containing_type id, containing_type name, COUNT(*) count FROM n GROUP BY scope_key, containing_type ORDER BY containing_type COLLATE NOCASE`).all({ project }) as { id: string; name: string; count: number }[];
  }
  methods(project: string, classId: string): MethodNode[] {
    const rows = this.sqlite.prepare(`${active} SELECT data FROM n WHERE scope_key || ':' || containing_type = @classId ORDER BY display_name COLLATE NOCASE`).all({ project, classId }) as { data: string }[];
    return rows.map(r => publicNode(r.data));
  }
  symbols(project: string, query: string, prefix = false): MethodNode[] {
    const rows = this.sqlite.prepare(`${active} SELECT data FROM n WHERE ${prefix ? "instr(lower(name), lower(@query)) = 1" : "instr(lower(display_name || ' ' || containing_type), lower(@query)) > 0"} ORDER BY name COLLATE NOCASE LIMIT 100`).all({ project, query }) as { data: string }[];
    return rows.map(r => publicNode(r.data));
  }
  search(project: string, query: string): SearchMatch[] {
    if (!query.trim()) return [];
    const rows = this.sqlite.prepare(`${active} SELECT data,source_text FROM n WHERE instr(lower(source_text), lower(@query)) > 0 ORDER BY display_name COLLATE NOCASE`).iterate({ project, query: query.trim() }) as Iterable<{ data: string; source_text: string }>;
    const results: SearchMatch[] = [];
    for (const row of rows) {
      const method = publicNode(row.data);
      let matches = 0;
      for (const [i, line] of row.source_text.split(/\r?\n/).entries()) {
        if (!line.toLowerCase().includes(query.trim().toLowerCase())) continue;
        results.push({ method, line_number: method.location.start_line + i, line_text: line });
        if (results.length === 100) return results;
        if (++matches === 5) break;
      }
    }
    return results;
  }
}
