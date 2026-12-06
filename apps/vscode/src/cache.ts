import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { CallGraph } from "./protocol";

const schemaVersion = 1;
const maxEntries = 200;
const maxAge = 7 * 24 * 60 * 60 * 1000;

export function cacheKey(symbolId: string, content: string): string {
  return createHash("sha256").update(symbolId).update("\0").update(content).digest("hex");
}

/** The cache is optional. A missing SQLite runtime or a damaged database cannot block live queries. */
export class GraphCache {
  private database?: Promise<DatabaseSync | undefined>;

  constructor(private readonly directory?: string) {}

  async read(key: string): Promise<CallGraph | undefined> {
    try {
      const db = await this.connect();
      const row = db?.prepare("SELECT graph FROM snapshots WHERE key = ? AND updated > ?").get(key, Date.now() - maxAge);
      if (typeof row?.graph === "string") {
        const graph = JSON.parse(row.graph) as CallGraph;
        if (typeof graph.focusId === "string" && Array.isArray(graph.nodes) && Array.isArray(graph.edges)) return graph;
      }
    } catch {
      // The live graph is still available.
    }
  }

  async write(key: string, graph: CallGraph): Promise<void> {
    try {
      const db = await this.connect();
      if (!db) return;
      db.prepare("INSERT OR REPLACE INTO snapshots (key, updated, graph) VALUES (?, ?, ?)")
        .run(key, Date.now(), JSON.stringify(graph));
      db.prepare("DELETE FROM snapshots WHERE updated < ? OR key IN (SELECT key FROM snapshots ORDER BY updated DESC LIMIT -1 OFFSET ?)")
        .run(Date.now() - maxAge, maxEntries);
    } catch {
      // The live graph is still available.
    }
  }

  async clear(): Promise<void> {
    const db = await this.connect();
    db?.exec("DELETE FROM snapshots");
    db?.exec("VACUUM");
  }

  async close(): Promise<void> {
    (await this.database)?.close();
  }

  private connect(): Promise<DatabaseSync | undefined> | undefined {
    if (this.directory) this.database ??= this.open(this.directory).catch(() => undefined);
    return this.database;
  }

  private async open(directory: string): Promise<DatabaseSync | undefined> {
    await mkdir(directory, { recursive: true });
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(join(directory, "call-graphs.sqlite"));
    try {
      const version = db.prepare("PRAGMA user_version").get()?.user_version;
      if (version === 0) {
        db.exec(`
          BEGIN;
          CREATE TABLE snapshots (key TEXT PRIMARY KEY, updated INTEGER NOT NULL, graph TEXT NOT NULL);
          CREATE INDEX snapshots_updated ON snapshots (updated);
          PRAGMA user_version = ${schemaVersion};
          COMMIT;
        `);
      }
      if (version === 0 || version === schemaVersion) return db;
    } catch (error) {
      db.close();
      throw error;
    }
    db.close();
  }
}
