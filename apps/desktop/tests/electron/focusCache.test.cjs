const { test } = require("node:test");
const assert = require("node:assert/strict");
const { ProjectStore } = require("../../dist-electron/store.js");
const { GraphStore } = require("../../dist-electron/db/graphStore.js");
const { FocusGraphCache } = require("../../dist-electron/db/focusGraphCache.js");

function fixture(t, capacity) {
  const registry = new ProjectStore(require("node:os").tmpdir(), { dbFileName: ":memory:" });
  t.after(() => registry.close());
  const store = new GraphStore(registry.sqlite, capacity);
  let focusQueries = 0;
  let nodeQueries = 0;
  const prepare = registry.sqlite.prepare;
  registry.sqlite.prepare = function(sql) {
    if (sql.startsWith("WITH RECURSIVE active")) focusQueries++;
    if (sql.includes("SELECT data FROM n WHERE id = @id")) nodeQueries++;
    return prepare.call(this, sql);
  };
  const batch = (project, revision, ids, edges = []) => {
    store.ingest({ type: "node_batch", project_id: project, request_id: revision, scope_key: "scope",
      items: ids.map(id => ({ id, kind: "method", language: "csharp", name: id, arguments: "()",
        display_name: `${id}()`, fully_qualified_name: `Sample.${id}()`, containing_type: "Sample",
        file_path: "/test.cs", source_text: `void ${id}() {}`, location: {
          file_path: "/test.cs", start_line: 1, start_column: 1, end_line: 1, end_column: 12,
        } })) });
    store.ingest({ type: "edge_batch", project_id: project, request_id: revision, scope_key: "scope",
      items: edges.map(([source, target]) => ({ source, target, kind: "calls" })) });
  };
  const project = (name, ids, edges) => {
    const id = registry.upsert(`/test/${name}`).id;
    batch(id, "v1", ids, edges);
    store.activate(id, "v1", ["scope"], ["scope"]);
    return id;
  };
  return { registry, store, batch, project, queries: () => focusQueries, nodeQueries: () => nodeQueries };
}

test("focus cache hits skip recursive SQL and promote entries before LRU eviction", t => {
  const f = fixture(t, 2);
  const project = f.project("one", ["A", "B", "C", "D"], [["A", "B"], ["B", "D"]]);
  f.store.focus(project, "A");
  const b = f.store.focus(project, "B");
  assert.deepEqual(Object.keys(b.methods).sort(), ["A", "B", "D"]);
  assert.equal(f.queries(), 4);
  f.store.focus(project, "A"); // Promote A, making B least recently used.
  assert.equal(f.queries(), 4);
  f.store.focus(project, "C");
  assert.equal(f.queries(), 6);
  f.store.focus(project, "A");
  assert.equal(f.queries(), 6);
  f.store.focus(project, "B");
  assert.equal(f.queries(), 8);
});

test("the default capacity is 50 entries and promotion works at the limit", t => {
  const f = fixture(t);
  const names = Array.from({ length: 51 }, (_, i) => `M${i}`);
  const project = f.project("many", names);
  names.slice(0, 50).forEach(id => f.store.focus(project, id));
  assert.equal(f.queries(), 100);
  f.store.focus(project, "M0");
  f.store.focus(project, "M50");
  f.store.focus(project, "M0");
  assert.equal(f.queries(), 102);
  f.store.focus(project, "M1");
  assert.equal(f.queries(), 104);
});

test("cache capacity is shared across projects and identical method IDs are isolated", t => {
  const f = fixture(t, 2);
  const one = f.project("one", ["A", "B"], [["A", "B"]]);
  const two = f.project("two", ["A", "C"], [["A", "C"]]);
  assert.deepEqual(Object.keys(f.store.focus(one, "A").methods).sort(), ["A", "B"]);
  assert.deepEqual(Object.keys(f.store.focus(two, "A").methods).sort(), ["A", "C"]);
  f.store.focus(two, "C"); // Evicts one's A across the shared capacity.
  assert.equal(f.queries(), 6);
  f.store.focus(two, "A");
  assert.equal(f.queries(), 6);
  f.store.focus(one, "A");
  assert.equal(f.queries(), 8);
});

test("successful activation invalidates one project and returns new callees", t => {
  const f = fixture(t);
  const one = f.project("one", ["A", "B"], [["A", "B"]]);
  const two = f.project("two", ["A"]);
  f.store.focus(one, "A"); f.store.focus(two, "A");
  f.batch(one, "v2", ["A", "C"], [["A", "C"]]);
  f.store.activate(one, "v2", ["scope"], ["scope"]);
  f.store.focus(two, "A");
  assert.equal(f.queries(), 4);
  assert.deepEqual(Object.keys(f.store.focus(one, "A").methods).sort(), ["A", "C"]);
  assert.equal(f.queries(), 6);
  assert.throws(() => f.store.focus(one, "B"), /method not found/);
});

test("failed activation and discarded staging retain the valid cached revision", t => {
  const f = fixture(t);
  const project = f.project("one", ["A", "B"], [["A", "B"]]);
  const initial = f.store.focus(project, "A");
  f.batch(project, "broken", ["A"], [["A", "missing"]]);
  assert.throws(() => f.store.activate(project, "broken", ["scope"], ["scope"]), /missing endpoint/);
  f.store.discard(project, "broken");
  assert.deepEqual(f.store.focus(project, "A"), initial);
  assert.equal(f.queries(), 2);
  f.batch(project, "stale", ["A", "C"], [["A", "C"]]);
  f.store.discard(project, "stale");
  f.store.focus(project, "A");
  assert.equal(f.queries(), 2);
});

test("missing methods are never cached and clearing on close frees only that project", t => {
  const f = fixture(t);
  const one = f.project("one", ["A"]);
  const two = f.project("two", ["A"]);
  for (let i = 0; i < 2; i++) assert.throws(() => f.store.focus(one, "missing"), /method not found/);
  assert.equal(f.nodeQueries(), 2);
  f.store.focus(one, "A"); f.store.focus(two, "A");
  f.store.clearFocusCache(one);
  f.store.focus(two, "A");
  assert.equal(f.queries(), 4);
  f.store.focus(one, "A");
  assert.equal(f.queries(), 6);
  f.store.cleanup();
  f.store.focus(two, "A");
  assert.equal(f.queries(), 8);
  f.registry.remove(one);
  assert.throws(() => f.store.focus(one, "A"), /project not found/);
});

test("cache keys include revision and capacity can be disabled", () => {
  const graph = { methods: {}, edges: [] };
  const cache = new FocusGraphCache(1);
  cache.set("p", "v1", "A", graph);
  assert.equal(cache.get("p", "v1", "A"), graph);
  assert.equal(cache.get("p", "v2", "A"), undefined);
  const disabled = new FocusGraphCache(0);
  disabled.set("p", "v1", "A", graph);
  assert.equal(disabled.get("p", "v1", "A"), undefined);
  assert.throws(() => new FocusGraphCache(-1), /Invalid/);
});
