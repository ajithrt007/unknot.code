import * as fs from "node:fs";
import * as path from "node:path";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { DatabaseSync } from "node:sqlite";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";
import type { ProjectSummary, MethodGraph, MethodNode, SearchMatch, EditorMetadata, MethodFlow, CallRelationship, DiffGraph, MethodSource } from "./types";
import type { IndexEvent, IndexedNode } from "./workerProtocol";
// Schema
// Drizzle models for the UnKnot Code SQLite database (`unknotcode.db`).
//
// Add future tables (cached graphs, settings, …) here and regenerate
// migrations with:
//   bun run db:generate


export const projects = sqliteTable("projects", {
  id: text("id").primaryKey(),
  // Canonical filesystem path (realpath). Unique — one row per project.
  path: text("path").notNull().unique(),
  displayName: text("display_name").notNull(),
  // Unix seconds.
  lastOpenedAt: integer("last_opened_at").notNull(),
  activeScopes: text("active_scopes").notNull().default("{}"),
  indexStatus: text("index_status").notNull().default("idle"),
  lastError: text("last_error"),
  lastIndexedAt: integer("last_indexed_at"),
});

export const nodes = sqliteTable("nodes", {
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  revision: text("revision").notNull(),
  scopeKey: text("scope_key").notNull(),
  id: text("id").notNull(),
  kind: text("kind").notNull(),
  language: text("language").notNull(),
  name: text("name").notNull(),
  arguments: text("arguments").notNull().default("()"),
  displayName: text("display_name").notNull(),
  containingType: text("containing_type").notNull(),
  filePath: text("file_path").notNull(),
  sourceText: text("source_text").notNull(),
  data: text("data").notNull(),
}, (table) => [
  primaryKey({ columns: [table.projectId, table.scopeKey, table.revision, table.id] }),
  index("nodes_id_idx").on(table.projectId, table.id),
  index("nodes_file_idx").on(table.projectId, table.filePath),
  index("nodes_names_idx").on(table.projectId, table.containingType, table.name),
]);

export const edges = sqliteTable("edges", {
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  revision: text("revision").notNull(),
  scopeKey: text("scope_key").notNull(),
  source: text("source").notNull(),
  target: text("target").notNull(),
  kind: text("kind").notNull(),
}, (table) => [
  primaryKey({ columns: [table.projectId, table.scopeKey, table.revision, table.source, table.target, table.kind] }),
  index("edges_source_idx").on(table.projectId, table.source),
  index("edges_target_idx").on(table.projectId, table.target),
]);

export type ProjectRow = typeof projects.$inferSelect;
export type NewProjectRow = typeof projects.$inferInsert;

// Connection and migrations
// SQLite connection + Drizzle migrations for the Electron main process.
//
// Layout after `tsc -p tsconfig.electron.json`:
//   dist-electron/databaseService.js + dist-electron/db/migrations/*.sql
// (`tsc` doesn't copy *.sql, so `build:electron` copies the migrations
// folder — see package.json.)


export const DB_FILE = "unknotcode.db";

export interface OpenDbOptions {
  /** Override the migrations folder (tests, custom installs). */
  migrationsFolder?: string;
  /** Override the db filename (tests use `:memory:` or a temp file). */
  dbFileName?: string;
}

export interface OpenDbResult {
  sqlite: DatabaseSync;
  close: () => void;
}

function resolveMigrationsDir(): string | null {
  const candidates = [
    // Compiled layout: dist-electron/databaseService.js -> dist-electron/db/migrations
    path.join(__dirname, "db", "migrations"),
    // Running from source tree (bun/tsx) without a build.
    path.join(process.cwd(), "electron", "db", "migrations"),
    path.join(process.cwd(), "apps", "desktop", "electron", "db", "migrations"),
  ];
  for (const dir of candidates) {
    try {
      if (fs.statSync(dir).isDirectory()) return dir;
    } catch {
      // try next
    }
  }
  return null;
}

export function openDatabase(
  userDataDir: string,
  opts: OpenDbOptions = {},
): OpenDbResult {
  fs.mkdirSync(userDataDir, { recursive: true });
  // Keep using an existing database from before the rename, including its WAL.
  const legacyFile = "codegraph.db";
  const fileName = opts.dbFileName ?? (fs.existsSync(path.join(userDataDir, DB_FILE))
    ? DB_FILE : fs.existsSync(path.join(userDataDir, legacyFile)) ? legacyFile : DB_FILE);
  const sqlite = new DatabaseSync(fileName === ":memory:" ? fileName : path.join(userDataDir, fileName), { timeout: 5000 });
  try {
    sqlite.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
    const migrationsFolder = opts.migrationsFolder ?? resolveMigrationsDir();
    if (!migrationsFolder) {
      throw new Error("database migrations folder not found — run `bun run build:electron` to copy migrations");
    }
    const migrations = readMigrationFiles({ migrationsFolder });
    sqlite.exec("CREATE TABLE IF NOT EXISTS __drizzle_migrations (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at numeric)");
    const latest = sqlite.prepare("SELECT created_at FROM __drizzle_migrations ORDER BY created_at DESC LIMIT 1").get() as { created_at: number } | undefined;
    transaction(sqlite, () => {
      for (const migration of migrations) {
        if (!latest || latest.created_at < migration.folderMillis) {
          for (const statement of migration.sql) sqlite.exec(statement);
          sqlite.prepare("INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)").run(migration.hash, migration.folderMillis);
        }
      }
    })();
    return { sqlite, close: () => sqlite.close() };
  } catch (error) {
    sqlite.close();
    throw error;
  }
}

function transaction<T>(sqlite: DatabaseSync, operation: () => T): () => T {
  return () => {
    sqlite.exec("BEGIN");
    try {
      const result = operation();
      sqlite.exec("COMMIT");
      return result;
    } catch (error) {
      sqlite.exec("ROLLBACK");
      throw error;
    }
  };

}

// Project registry
// Project registry backed by Node SQLite.
// Lives in `userData/unknotcode.db`; schema and migrations in `db/`.
// Public API (list/upsert/byId/remove) is what GraphService and the IPC
// layer consume.


function toSummary(row: ProjectRow): ProjectSummary {
  return {
    id: row.id,
    path: row.path,
    display_name: row.displayName,
    last_opened_at: row.lastOpenedAt,
  };
}

export class ProjectStore {
  readonly sqlite: DatabaseSync;
  private closeDb: () => void;

  constructor(userDataDir: string, opts: OpenDbOptions = {}) {
    const opened = openDatabase(userDataDir, opts);
    this.sqlite = opened.sqlite;
    this.closeDb = opened.close;
  }

  /** Release the SQLite handle (call on app quit in tests/embedding). */
  close(): void {
    this.closeDb();
  }

  list(): ProjectSummary[] {
    const rows = this.sqlite.prepare("SELECT id, path, display_name AS displayName, last_opened_at AS lastOpenedAt FROM projects ORDER BY last_opened_at DESC, display_name ASC").all() as ProjectRow[];
    return rows.map(toSummary);
  }

  upsert(canonicalPath: string): ProjectSummary {
    const now = Math.floor(Date.now() / 1000);
    const display =
      path.basename(canonicalPath, path.extname(canonicalPath)) ||
      path.basename(canonicalPath) ||
      "Untitled project";

    const existing = this.sqlite.prepare("SELECT id FROM projects WHERE path = ?").get(canonicalPath) as { id: string } | undefined;
    if (existing) {
      this.sqlite.prepare("UPDATE projects SET display_name = ?, last_opened_at = ? WHERE path = ?").run(display, now, canonicalPath);
      return { id: existing.id, path: canonicalPath, display_name: display, last_opened_at: now };
    }

    // Stable id scheme: `project-<unix-seconds>-<path-hash>`.
    let id = `project-${now}-${stableHash(canonicalPath)}`;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        this.sqlite.prepare("INSERT INTO projects (id, path, display_name, last_opened_at) VALUES (?, ?, ?, ?)").run(id, canonicalPath, display, now);
        break;
      } catch (e) {
        const msg = (e as Error).message ?? "";
        // PK collision across different paths in the same second is
        // ~impossible (needs identical hash), but never fail the open.
        if (msg.includes("UNIQUE constraint failed: projects.id") && attempt < 2) {
          id = `project-${now}-${stableHash(canonicalPath)}-${Math.floor(Math.random() * 1e6)}`;
          continue;
        }
        throw e;
      }
    }
    return { id, path: canonicalPath, display_name: display, last_opened_at: now };
  }

  byId(projectId: string): ProjectSummary {
    const row = this.sqlite.prepare("SELECT id, path, display_name AS displayName, last_opened_at AS lastOpenedAt FROM projects WHERE id = ?").get(projectId) as ProjectRow | undefined;
    if (!row) throw new Error(`project not found: ${projectId}`);
    return toSummary(row);
  }

  remove(projectId: string): void {
    const info = this.sqlite.prepare("DELETE FROM projects WHERE id = ?").run(projectId);
    if (info.changes === 0) {
      throw new Error(`project not found: ${projectId}`);
    }
  }
}

export function stableHash(value: string): number {
  let h = 0;
  for (let i = 0; i < value.length; i++) {
    h = (Math.imul(h, 31) + value.charCodeAt(i)) | 0;
  }
  return Math.abs(h);
}

// Focus graph cache

export class FocusGraphCache {
  private entries = new Map<string, { project: string; graph: MethodGraph }>();

  constructor(private capacity = 50) {
    if (!Number.isSafeInteger(capacity) || capacity < 0) throw new Error("Invalid focus cache capacity");
  }

  get(project: string, revision: string, id: string): MethodGraph | undefined {
    const key = JSON.stringify([project, revision, id]);
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.graph;
  }

  set(project: string, revision: string, id: string, graph: MethodGraph): void {
    if (!this.capacity) return;
    const key = JSON.stringify([project, revision, id]);
    this.entries.delete(key);
    this.entries.set(key, { project, graph });
    if (this.entries.size > this.capacity) this.entries.delete(this.entries.keys().next().value!);
  }

  clear(project?: string): void {
    if (project === undefined) { this.entries.clear(); return; }
    for (const [key, entry] of this.entries) if (entry.project === project) this.entries.delete(key);
  }
}

// Indexed graph storage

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
  constructor(private sqlite: DatabaseSync, focusCacheCapacity = 50) {
    this.focusCache = new FocusGraphCache(focusCacheCapacity);
  }

  clearFocusCache(project?: string): void { this.focusCache.clear(project); }

  cleanup(): void {
    transaction(this.sqlite, () => {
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
    return transaction(this.sqlite, () => ({ graph: this.roots(project), ...this.state(project) }))();
  }
  status(project: string, status: string, error: string | null = null): void {
    this.sqlite.prepare("UPDATE projects SET index_status = ?, last_error = ? WHERE id = ?").run(status, error, project);
  }
  ingest(event: IndexEvent): void {
    if (event.type !== "node_batch" && event.type !== "edge_batch") return;
    transaction(this.sqlite, () => {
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
    transaction(this.sqlite, () => {
      this.sqlite.prepare("DELETE FROM edges WHERE project_id = ? AND revision = ?").run(project, revision);
      this.sqlite.prepare("DELETE FROM nodes WHERE project_id = ? AND revision = ?").run(project, revision);
    })();
  }
  activate(project: string, revision: string, affected: string[], all: string[]): void {
    transaction(this.sqlite, () => {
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
    const edges = this.sqlite.prepare(`${cte} SELECT DISTINCT source,target,kind FROM e WHERE source IN (SELECT id FROM visible) AND target IN (SELECT id FROM visible)`).all({ project, id }) as unknown as MethodGraph["edges"];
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

// Baseline comparison storage

type Row = { id: string; data: string; source_text: string; file_path: string };
const edgeId = (e: CallRelationship) => JSON.stringify([e.source, e.target, e.kind]);
const normalizeText = (value: string) => value.replace(/\r\n?/g, "\n");

export class DiffStore {
  constructor(private sqlite: DatabaseSync, private graph: GraphStore) {
    // TEMP belongs to this connection, so it cannot survive an app restart.
    sqlite.exec(`CREATE TEMP TABLE baseline_nodes(project TEXT, baseline TEXT, id TEXT, data TEXT, source_text TEXT, file_path TEXT, PRIMARY KEY(project,baseline,id));
      CREATE TEMP TABLE baseline_edges(project TEXT, baseline TEXT, source TEXT, target TEXT, kind TEXT, PRIMARY KEY(project,baseline,source,target,kind));`);
  }
  clear(project: string, keep?: string): void {
    transaction(this.sqlite, () => {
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
    transaction(this.sqlite, () => {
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
    const nowEdges = (this.sqlite.prepare(`${active} SELECT DISTINCT source,target,kind FROM e`).all({ project }) as unknown as CallRelationship[]).filter(edge => nowNodes.has(edge.source) && nowNodes.has(edge.target));
    const oldEdges = this.sqlite.prepare("SELECT source,target,kind FROM baseline_edges WHERE project=? AND baseline=?").all(project, baseline) as unknown as CallRelationship[];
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
      else if (normalizeText(row.source_text) !== normalizeText(before.source_text) || row.file_path !== before.file_path || changedRelationships.has(row.id))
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

// Worker-backed service

type Methods<T> = { [K in keyof T]: T[K] extends (...args: never[]) => unknown ? K : never }[keyof T];
export class DatabaseService {
  private worker: Worker;
  private nextId = 0;
  private failure: Error | null = null;
  private pending = new Map<number, { resolve: (value: never) => void; reject: (error: Error) => void }>();
  readonly ready: Promise<void>;
  constructor(userDataDir: string) {
    this.worker = new Worker(__filename, { workerData: { databaseServiceWorker: true, userDataDir } });
    this.ready = new Promise((resolve, reject) => {
      this.worker.on("message", message => {
        if (message.ready) { resolve(); return; }
        const call = this.pending.get(message.id);
        if (!call) return;
        this.pending.delete(message.id);
        if (message.error) call.reject(new Error(message.error)); else call.resolve(message.result as never);
      });
      const fail = (error: Error) => {
        this.failure = error;
        reject(error);
        for (const call of this.pending.values()) call.reject(error);
        this.pending.clear();
      };
      this.worker.on("error", fail);
      this.worker.on("exit", code => fail(new Error(`Graph database worker exited (${code})`)));
    });
  }
  private async call(target: string, method: string, args: unknown[]): Promise<never> {
    await this.ready;
    if (this.failure) throw this.failure;
    return new Promise((resolve, reject) => {
      const id = ++this.nextId;
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ id, target, method, args });
    });
  }
  registry<K extends Methods<ProjectStore>>(method: K, ...args: Parameters<Extract<ProjectStore[K], (...args: never[]) => unknown>>): Promise<ReturnType<Extract<ProjectStore[K], (...args: never[]) => unknown>>> {
    return this.call("registry", method, args);
  }
  graph<K extends Methods<GraphStore>>(method: K, ...args: Parameters<Extract<GraphStore[K], (...args: never[]) => unknown>>): Promise<ReturnType<Extract<GraphStore[K], (...args: never[]) => unknown>>> {
    return this.call("graph", method, args);
  }
  diff<K extends Methods<DiffStore>>(method: K, ...args: Parameters<Extract<DiffStore[K], (...args: never[]) => unknown>>): Promise<ReturnType<Extract<DiffStore[K], (...args: never[]) => unknown>>> {
    return this.call("diff", method, args);
  }
  async close(): Promise<void> {
    await this.registry("close");
    await this.worker.terminate();
  }
}

// Worker entry point
if (!isMainThread && workerData?.databaseServiceWorker) {

  const registry = new ProjectStore(workerData.userDataDir);
  const graph = new GraphStore(registry.sqlite);
  graph.cleanup();
  const diff = new DiffStore(registry.sqlite, graph);
  parentPort!.on("message", ({ id, target, method, args }) => {
    try {
      const object = target === "registry" ? registry : target === "diff" ? diff : graph;
      const result = (object as unknown as Record<string, (...args: unknown[]) => unknown>)[method](...args);
      parentPort!.postMessage({ id, result });
    } catch (error) {
      parentPort!.postMessage({ id, error: (error as Error).message });
    }
  });
  parentPort!.postMessage({ ready: true });
}
