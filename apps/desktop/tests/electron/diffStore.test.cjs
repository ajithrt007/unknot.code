const { test } = require("node:test");
const assert = require("node:assert/strict");
const { ProjectStore } = require("../../dist-electron/store.js");
const { GraphStore } = require("../../dist-electron/db/graphStore.js");
const { DiffStore } = require("../../dist-electron/db/diffStore.js");
function fixture(t) {
  const registry = new ProjectStore(require("node:os").tmpdir(), { dbFileName: ":memory:" });
  t.after(() => registry.close());
  const project = registry.upsert("/test/root").id;
  const graph = new GraphStore(registry.sqlite); const diff = new DiffStore(registry.sqlite, graph);
  const ingest = (old, nodes, edges) => {
    const base = { version: 1, project_id: project, request_id: "v1", scope_key: "a" };
    const items = nodes.map(([id, source = `void ${id}() {}`]) => ({ id, kind: "method", language: "csharp", name: id, arguments: "()", display_name: id, containing_type: "C", fully_qualified_name: `C.${id}()`, source_text: source, file_path: "/test/C.cs",
      location: { file_path: "/test/C.cs", start_line: 5, start_column: 1, end_line: 5, end_column: 20 } }));
    for (const event of [{ ...base, type: "node_batch", items }, { ...base, type: "edge_batch", items: edges.map(([source, target, kind = "calls"]) => ({ source, target, kind })) }]) {
      if (old) diff.ingest(project, "base", event); else graph.ingest(event);
    }
    if (!old) graph.activate(project, "v1", ["a"], ["a"]);
  };
  return { registry, project, graph, diff, ingest };
}
test("diff includes removed methods and historical callers, with current metadata preferred", t => {
  const { project, graph, diff, ingest } = fixture(t);
  ingest(true, [["Root"], ["Caller"], ["Removed"]], [["Root", "Caller"], ["Caller", "Removed"]]);
  ingest(false, [["Root"], ["Caller"], ["Added"]], [["Root", "Caller"], ["Caller", "Added"]]);
  const result = diff.compare(project, "base", "sha", "comparison");
  assert.deepEqual(result.counts, { added: 1, modified: 1, removed: 1 });
  assert.deepEqual(result.affected_ids, ["Root"]);
  assert.equal(result.node_changes["baseline:base:Removed"], "removed");
  assert.ok(result.graph.edges.some(e => e.target === "baseline:base:Removed"));
  assert.equal(diff.source(project, "base", "baseline:base:Removed").code, "void Removed() {}");
  assert.throws(() => graph.node(project, "baseline:base:Removed"), /not found/);
});
test("line shifts and line endings are ignored; formatting, paths, and relationships count", t => {
  const { project, diff, ingest } = fixture(t);
  ingest(true, [["Same", "void Same() {\r\n}"], ["Format", "void Format() {}"], ["Contract"], ["Impl"]], [["Contract", "Impl", "implements"]]);
  ingest(false, [["Same", "void Same() {\n}"], ["Format", "void Format() { }"], ["Contract"], ["Impl"]], []);
  const result = diff.compare(project, "base", "sha", "comparison");
  assert.equal(result.node_changes.Same, undefined);
  assert.equal(result.node_changes.Format, "modified");
  assert.equal(result.node_changes.Contract, "modified");
});
test("temporary data is isolated from persistent tables and cleaned per project", t => {
  const { registry, project, diff, ingest } = fixture(t);
  ingest(true, [["Old"]], []); ingest(false, [["New"]], []);
  assert.equal(registry.sqlite.prepare("SELECT count(*) count FROM sqlite_master WHERE name LIKE 'baseline_%'").get().count, 0);
  assert.equal(registry.sqlite.prepare("SELECT count(*) count FROM sqlite_temp_master WHERE name LIKE 'baseline_%' AND type='table'").get().count, 2);
  diff.clear(project);
  assert.equal(registry.sqlite.prepare("SELECT count(*) count FROM baseline_nodes").get().count, 0);
  assert.equal(registry.sqlite.prepare("SELECT count(*) count FROM nodes").get().count, 1);
});

test("ignored untracked methods are not changes, but can still be affected callers", t => {
  const { registry, project, diff, ingest } = fixture(t);
  ingest(true, [["Changed", "void Changed() {}"]], []);
  ingest(false, [["Changed", "void Changed() { /* changed */ }"], ["Ignored"]], [["Ignored", "Changed"]]);
  registry.sqlite.prepare("UPDATE nodes SET file_path='/test/Ignored.cs' WHERE id='Ignored'").run();
  const result = diff.compare(project, "base", "sha", "comparison", undefined, ["/test/C.cs"]);
  assert.deepEqual(result.counts, { added: 0, modified: 1, removed: 0 });
  assert.ok(result.affected_ids.includes("Ignored"));
});
test("large execution payloads never leak into a diff graph response", t => {
  const { registry, project, diff, ingest } = fixture(t);
  ingest(true, [["Changed", "void Changed() {}"]], []);
  ingest(false, [["Changed", "void Changed() { /* change */ }"]], []);
  const row = registry.sqlite.prepare("SELECT data FROM nodes WHERE id='Changed'").get();
  const data = JSON.parse(row.data); data.execution_flow = { huge: "x".repeat(10000) }; data.editor_metadata = { tokens: [] };
  registry.sqlite.prepare("UPDATE nodes SET data=? WHERE id='Changed'").run(JSON.stringify(data));
  const result = diff.compare(project, "base", "sha", "comparison");
  assert.equal(result.graph.methods.Changed.execution_flow, undefined);
  assert.equal(result.graph.methods.Changed.editor_metadata, undefined);
});

test("code comparison returns isolated original and indexed saved declarations for every change kind", t => {
  const { project, registry, diff, ingest } = fixture(t);
  ingest(true, [["Modified", "void Modified() { Old(); }"], ["Removed"]], []);
  ingest(false, [["Modified", "void Modified() { New(); }"], ["Added"]], []);
  const changed = diff.methodSource(project, "base", "Modified");
  assert.equal(changed.original.code, "void Modified() { Old(); }");
  assert.equal(changed.modified.code, "void Modified() { New(); }");
  assert.equal(changed.original.start_line, 5); assert.equal(changed.modified.start_line, 5);
  assert.equal(changed.original_path, "/test/C.cs");
  assert.equal(diff.methodSource(project, "base", "Added").original, null);
  assert.equal(diff.methodSource(project, "base", "baseline:base:Removed").modified, null);
  assert.throws(() => diff.methodSource(project, "base", "baseline:wrong:Removed"), /outdated/);
  assert.throws(() => diff.methodSource(project, "base", "Unknown"), /no longer/);
  registry.sqlite.prepare("UPDATE baseline_nodes SET file_path='/test/Old.cs' WHERE id='Modified'").run();
  assert.equal(diff.methodSource(project, "base", "Modified").original_path, "/test/Old.cs");
});
