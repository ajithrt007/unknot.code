// SQLite connection + Drizzle migrations for the Electron main process.
//
// Layout after `tsc -p tsconfig.electron.json`:
//   dist-electron/db/client.js + dist-electron/db/migrations/*.sql
// (`tsc` doesn't copy *.sql, so `build:electron` copies the migrations
// folder — see package.json.)

import * as fs from "node:fs";
import * as path from "node:path";
import Database from "better-sqlite3";
import { drizzle, type BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import * as schema from "./schema";

export type AppDatabase = BetterSQLite3Database<typeof schema>;

export const DB_FILE = "codegraph.db";

export interface OpenDbOptions {
  /** Override the migrations folder (tests, custom installs). */
  migrationsFolder?: string;
  /** Override the db filename (tests use `:memory:` or a temp file). */
  dbFileName?: string;
}

export interface OpenDbResult {
  db: AppDatabase;
  sqlite: Database.Database;
  close: () => void;
}

function resolveMigrationsDir(): string | null {
  const candidates = [
    // Compiled layout: dist-electron/db/client.js -> dist-electron/db/migrations
    path.join(__dirname, "migrations"),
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
  const fileName = opts.dbFileName ?? DB_FILE;
  const sqlite =
    fileName === ":memory:"
      ? new Database(":memory:")
      : new Database(path.join(userDataDir, fileName));

  sqlite.pragma("journal_mode = WAL");
  sqlite.pragma("foreign_keys = ON");

  const db = drizzle(sqlite, { schema });

  const migrationsFolder = opts.migrationsFolder ?? resolveMigrationsDir();
  if (!migrationsFolder) {
    throw new Error(
      "database migrations folder not found — run `bun run build:electron` " +
        "to compile the main process and copy electron/db/migrations",
    );
  }
  migrate(db, { migrationsFolder });

  return {
    db,
    sqlite,
    close: () => sqlite.close(),
  };
}
