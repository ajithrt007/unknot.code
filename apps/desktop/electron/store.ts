// Project registry backed by SQLite (better-sqlite3) + Drizzle ORM.
// Lives in `userData/codegraph.db`; schema and migrations in `db/`.
// Public API (list/upsert/byId/remove) is what GraphService and the IPC
// layer consume.

import * as path from "node:path";
import { asc, desc, eq } from "drizzle-orm";
import { openDatabase, type AppDatabase, type OpenDbOptions } from "./db/client";
import { projects } from "./db/schema";
import type { ProjectRow } from "./db/schema";
import type { ProjectSummary } from "./types";
import type Database from "better-sqlite3";

function toSummary(row: ProjectRow): ProjectSummary {
  return {
    id: row.id,
    path: row.path,
    display_name: row.displayName,
    last_opened_at: row.lastOpenedAt,
  };
}

export class ProjectStore {
  readonly sqlite: Database.Database;
  private db: AppDatabase;
  private closeDb: () => void;

  constructor(userDataDir: string, opts: OpenDbOptions = {}) {
    const opened = openDatabase(userDataDir, opts);
    this.sqlite = opened.sqlite;
    this.db = opened.db;
    this.closeDb = opened.close;
  }

  /** Release the SQLite handle (call on app quit in tests/embedding). */
  close(): void {
    this.closeDb();
  }

  list(): ProjectSummary[] {
    return this.db
      .select()
      .from(projects)
      .orderBy(desc(projects.lastOpenedAt), asc(projects.displayName))
      .all()
      .map(toSummary);
  }

  upsert(canonicalPath: string): ProjectSummary {
    const now = Math.floor(Date.now() / 1000);
    const display =
      path.basename(canonicalPath, path.extname(canonicalPath)) ||
      path.basename(canonicalPath) ||
      "Untitled project";

    const existing = this.db
      .select()
      .from(projects)
      .where(eq(projects.path, canonicalPath))
      .get();

    if (existing) {
      this.db
        .update(projects)
        .set({ displayName: display, lastOpenedAt: now })
        .where(eq(projects.path, canonicalPath))
        .run();
      return { id: existing.id, path: canonicalPath, display_name: display, last_opened_at: now };
    }

    // Stable id scheme: `project-<unix-seconds>-<path-hash>`.
    let id = `project-${now}-${stableHash(canonicalPath)}`;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        this.db
          .insert(projects)
          .values({ id, path: canonicalPath, displayName: display, lastOpenedAt: now })
          .run();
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
    const row = this.db
      .select()
      .from(projects)
      .where(eq(projects.id, projectId))
      .get();
    if (!row) throw new Error(`project not found: ${projectId}`);
    return toSummary(row);
  }

  remove(projectId: string): void {
    const info = this.db.delete(projects).where(eq(projects.id, projectId)).run();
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
