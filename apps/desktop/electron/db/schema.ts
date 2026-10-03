// Drizzle models for the CodeGraph SQLite database (`codegraph.db`).
//
// Add future tables (cached graphs, settings, …) here and regenerate
// migrations with:
//   bun run db:generate

import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const projects = sqliteTable("projects", {
  id: text("id").primaryKey(),
  // Canonical filesystem path (realpath). Unique — one row per project.
  path: text("path").notNull().unique(),
  displayName: text("display_name").notNull(),
  // Unix seconds.
  lastOpenedAt: integer("last_opened_at").notNull(),
});

export type ProjectRow = typeof projects.$inferSelect;
export type NewProjectRow = typeof projects.$inferInsert;
