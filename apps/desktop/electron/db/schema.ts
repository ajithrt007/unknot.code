// Drizzle models for the UnKnot Code SQLite database (`codegraph.db`).
//
// Add future tables (cached graphs, settings, …) here and regenerate
// migrations with:
//   bun run db:generate

import { index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";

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
