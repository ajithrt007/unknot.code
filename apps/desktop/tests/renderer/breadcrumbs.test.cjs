const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");

const compiled = ts.transpileModule(fs.readFileSync(path.join(__dirname, "../../src/workspace/breadcrumbs.ts"), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const exported = {};
new Function("exports", compiled)(exported);
const { updateBreadcrumbs } = exported;
const graph = { methods: Object.fromEntries(["A", "B", "C", "D", "E"].map(id => [id, {
  id, name: id, arguments: "()", display_name: `Sample.${id}()`, fully_qualified_name: `Sample.${id}()`,
}])), edges: [] };
const visit = (trail, id, intent = { kind: "traverse" }) => updateBreadcrumbs(trail, graph, id, intent);
const ids = trail => trail.map(crumb => crumb.id);

test("breadcrumbs follow traversal, trim on backtracking, and continue a new branch", () => {
  let trail = ["A", "B", "D"].reduce((trail, id) => visit(trail, id), []);
  assert.deepEqual(ids(trail), ["A", "B", "D"]);
  trail = visit(trail, "B", { kind: "breadcrumb", index: 1 });
  assert.deepEqual(ids(trail), ["A", "B"]);
  assert.deepEqual(ids(visit(trail, "C")), ["A", "B", "C"]);
  assert.equal(trail[1].displayName, "B");
  assert.equal(trail[1].fullyQualifiedName, "Sample.B()");
});

test("reselecting the current node avoids duplicates while real cycles retain their visits", () => {
  let trail = visit(visit([], "A"), "B");
  assert.deepEqual(ids(visit(trail, "B")), ["A", "B"]);
  trail = visit(trail, "A");
  assert.deepEqual(ids(trail), ["A", "B", "A"]);
  assert.deepEqual(ids(visit(trail, "A", { kind: "breadcrumb", index: 0 })), ["A"]);
});

test("lookups reset the trail, restoration seeds it, and deselecting clears it", () => {
  const trail = visit(visit([], "A"), "B");
  assert.deepEqual(ids(visit(trail, "E", { kind: "lookup" })), ["E"]);
  assert.deepEqual(ids(visit([], "D", { kind: "lookup" })), ["D"]);
  assert.deepEqual(visit(trail, null), []);
  assert.deepEqual(visit([], null), []);
});

test("refresh updates available labels without dropping history outside the focus slice", () => {
  const trail = visit(visit(visit([], "A"), "B"), "D");
  const partial = { methods: { D: { ...graph.methods.D, arguments: "(int)", display_name: "Sample.D(int)", fully_qualified_name: "Sample.D(int)" } }, edges: [] };
  const refreshed = updateBreadcrumbs(trail, partial, "D", { kind: "refresh" });
  assert.deepEqual(ids(refreshed), ["A", "B", "D"]);
  assert.equal(refreshed[2].displayName, "D");
  assert.equal(trail[2].displayName, "D");
  assert.equal(refreshed[2].fullyQualifiedName, "Sample.D(int)");
  const renamed = updateBreadcrumbs(refreshed, { ...partial, methods: { D: { ...partial.methods.D, name: "RenamedD" } } }, "D", { kind: "refresh" });
  assert.equal(renamed[2].displayName, "RenamedD");
  assert.equal(refreshed[0].fullyQualifiedName, "Sample.A()");
});

test("missing focus nodes and stale breadcrumb indices cannot fabricate a trail", () => {
  assert.throws(() => visit([], "missing"), /missing from graph/);
  assert.throws(() => visit(visit([], "A"), "B", { kind: "breadcrumb", index: 0 }), /no longer available/);
});
