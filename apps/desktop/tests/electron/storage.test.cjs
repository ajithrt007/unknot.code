const { test } = require("node:test");
const assert = require("node:assert/strict");
const { ProjectStore } = require("../../dist-electron/store.js");
const { GraphStore } = require("../../dist-electron/db/graphStore.js");

function fixture(t) {
  const registry = new ProjectStore(require("node:os").tmpdir(), { dbFileName: ":memory:" });
  t.after(() => registry.close());
  const project = registry.upsert("/test/root").id;
  const store = new GraphStore(registry.sqlite);
  const batch = (revision, scope, ids, edges = []) => {
    store.ingest({ version: 1, type: "node_batch", project_id: project, request_id: revision, scope_key: scope,
      items: ids.map(id => ({ id, kind: "method", language: "csharp", name: id, arguments: "()", display_name: `C.${id}()`, fully_qualified_name: `C.${id}()`, containing_type: "C", file_path: "/test/C.cs", source_text: `void ${id}() {\n  Example();\n}`,
        location: { file_path: "/test/C.cs", start_line: 10, start_column: 1, end_line: 12, end_column: 2 } })) });
    store.ingest({ version: 1, type: "edge_batch", project_id: project, request_id: revision, scope_key: scope,
      items: edges.map(([source, target]) => ({ source, target, kind: "calls" })) });
  };
  return { registry, project, store, batch };
}
test("staging is invisible; activation and invalid-edge rollback are atomic", t => {
  const { project, store, batch } = fixture(t);
  batch("v1", "a", ["A", "B"], [["A", "B"]]);
  assert.deepEqual(store.roots(project).methods, {});
  store.activate(project, "v1", ["a"], ["a"]);
  batch("v2", "a", ["New"], [["New", "Missing"]]);
  assert.equal(store.node(project, "A").name, "A");
  assert.throws(() => store.activate(project, "v2", ["a"], ["a"]), /missing endpoint/);
  assert.equal(store.node(project, "A").name, "A");
  store.discard(project, "v2");
  assert.deepEqual(Object.keys(store.roots(project).methods), ["A"]);
});
test("focus includes recursive callers and immediate callees, is cycle-safe", t => {
  const { project, store, batch } = fixture(t);
  batch("v1", "a", ["A", "B", "C", "D", "E", "unused"], [["A", "B"], ["B", "C"], ["C", "B"], ["C", "D"], ["D", "E"]]);
  store.activate(project, "v1", ["a"], ["a"]);
  assert.deepEqual(Object.keys(store.focus(project, "C").methods).sort(), ["A", "B", "C", "D"]);
  assert.equal(store.focus(project, "C").edges.length, 4);
  assert.deepEqual(Object.keys(store.roots(project).methods).sort(), ["A", "unused"]);
});
test("scope replacement retains untouched scopes and removes deleted scopes", t => {
  const { project, store, batch, registry } = fixture(t);
  batch("v1", "a", ["A"], [["A", "B"]]); batch("v1", "b", ["B"]);
  store.activate(project, "v1", ["a", "b"], ["a", "b"]);
  batch("v2", "a", ["New"], [["New", "B"]]);
  store.activate(project, "v2", ["a"], ["a", "b"]);
  assert.equal(store.node(project, "B").name, "B");
  assert.throws(() => store.node(project, "A"));
  batch("v3", "a", ["Final"]);
  store.activate(project, "v3", ["a"], ["a"]);
  assert.throws(() => store.node(project, "B"));
  batch("interrupted", "a", ["Stray"]); store.cleanup();
  assert.equal(registry.sqlite.prepare("SELECT count(*) n FROM nodes").get().n, 1);
});
test("indexed source search preserves source lines; class and completion queries", t => {
  const { project, store, batch } = fixture(t);
  batch("v1", "a", ["Alpha", "Beta"]); store.activate(project, "v1", ["a"], ["a"]);
  assert.equal(store.search(project, "example")[0].line_number, 11);
  const classes = store.classes(project);
  assert.equal(classes[0].count, 2);
  assert.equal(store.methods(project, classes[0].id).length, 2);
  assert.deepEqual(store.symbols(project, "Al", true).map(n => n.id), ["Alpha"]);
});
test("recursive focus does not truncate long caller chains", t => {
  const { project, store, batch } = fixture(t);
  const ids = Array.from({ length: 1500 }, (_, i) => String(i));
  batch("v1", "a", ids, ids.slice(1).map((id, i) => [String(i), id]));
  store.activate(project, "v1", ["a"], ["a"]);
  assert.equal(Object.keys(store.focus(project, "1499").methods).length, 1500);
});
test("recursive focus crosses dispatch and implementation edges with their kinds intact", t => {
  const { project, store, batch } = fixture(t);
  batch("v1", "a", ["Startup", "Login", "Handler", "Interface", "Implementation"], [["Startup", "Login"], ["Handler", "Interface"]]);
  store.ingest({ version: 1, type: "edge_batch", project_id: project, request_id: "v1", scope_key: "a", items: [
    { source: "Login", target: "Handler", kind: "dispatches" },
    { source: "Interface", target: "Implementation", kind: "implements" },
  ] });
  store.activate(project, "v1", ["a"], ["a"]);
  const graph = store.focus(project, "Implementation");
  assert.deepEqual(Object.keys(graph.methods).sort(), ["Handler", "Implementation", "Interface", "Login", "Startup"]);
  assert.deepEqual(graph.edges.map(e => e.kind).sort(), ["calls", "calls", "dispatches", "implements"]);
});

test("editor metadata is source-only, versioned with atomic scope activation", t => {
  const { project, store, batch, registry } = fixture(t);
  batch("v1", "a", ["A"]);
  const metadata = { version: 1, tokens: [{ start_line: 10, start_column: 6, end_line: 10, end_column: 7, kind: "method" }], references: [] };
  const row = registry.sqlite.prepare("SELECT data FROM nodes WHERE id = 'A'").get();
  registry.sqlite.prepare("UPDATE nodes SET data = ? WHERE id = 'A'").run(JSON.stringify({ ...JSON.parse(row.data), editor_metadata: metadata }));
  store.activate(project, "v1", ["a"], ["a"]);
  assert.deepEqual(store.source(project, "A").editor_metadata, metadata);
  for (const node of [store.node(project, "A"), store.source(project, "A").method, ...Object.values(store.roots(project).methods),
    ...Object.values(store.focus(project, "A").methods), ...store.methods(project, store.classes(project)[0].id),
    ...store.symbols(project, "A"), ...store.search(project, "Example").map(match => match.method)]) {
    assert.equal("editor_metadata" in node, false);
  }
  batch("v2", "a", ["A"]);
  store.discard(project, "v2");
  assert.deepEqual(store.source(project, "A").editor_metadata, metadata);
  batch("v3", "a", ["A"]);
  store.activate(project, "v3", ["a"], ["a"]);
  assert.equal(store.source(project, "A").editor_metadata, undefined);
});

test("execution flow reads an active revision without leaking into method payloads", t => {
  const { project, store, batch, registry } = fixture(t);
  batch("v1", "a", ["A"]);
  const flow = { version: 1, status: "available", nodes: [{ id: "entry", kind: "entry", label: "Entry", calls: [] }], edges: [] };
  const row = registry.sqlite.prepare("SELECT data FROM nodes WHERE id = 'A'").get();
  registry.sqlite.prepare("UPDATE nodes SET data = ? WHERE id = 'A'").run(JSON.stringify({ ...JSON.parse(row.data), execution_flow: flow }));
  store.activate(project, "v1", ["a"], ["a"]);
  const revision = store.state(project).revision;
  assert.deepEqual(store.methodFlow(project, "A", revision).flow, flow);
  assert.equal(store.methodFlow(project, "A", revision).source_text, store.source(project, "A").text);
  assert.throws(() => store.methodFlow(project, "A", "old"), /Analysis changed/);
  for (const node of [store.node(project, "A"), store.source(project, "A").method, ...Object.values(store.roots(project).methods),
    ...Object.values(store.focus(project, "A").methods), ...store.methods(project, store.classes(project)[0].id),
    ...store.symbols(project, "A"), ...store.search(project, "Example").map(match => match.method)]) {
    assert.equal("execution_flow" in node, false);
  }
  batch("v2", "a", ["A"]);
  assert.deepEqual(store.methodFlow(project, "A", revision).flow, flow, "staging stays invisible");
  store.activate(project, "v2", ["a"], ["a"]);
  assert.throws(() => store.methodFlow(project, "A", revision), /Analysis changed/);
  assert.equal(store.methodFlow(project, "A", store.state(project).revision).flow, null, "older indexes request refresh");
});
