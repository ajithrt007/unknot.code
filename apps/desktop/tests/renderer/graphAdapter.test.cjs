const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");

function load(relative, requireModule) {
  const filename = path.join(__dirname, "../../src", relative);
  const compiled = ts.transpileModule(fs.readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const exports = {};
  new Function("exports", "require", compiled)(exports, requireModule);
  return exports;
}
const domain = load("domain/method.ts");
const layout = load("graph/positioning.ts");
const { estimateNodeSize } = layout;
const { toReactFlowEdges, applySelection } = load("graph/adapter.ts", name => {
  if (name === "./positioning") return layout;
  if (name === "./colors") return load("graph/colors.ts");
  if (name === "../domain/executionFlow") return load("domain/executionFlow.ts");
  assert.equal(name, "../domain/method"); return domain;
});

test("graph labels support full signatures with fixed width and compact height estimates", () => {
  const method = { id: "qualified-id", name: "GetOrder", arguments: "(int, string)",
    display_name: "Unrelated.DisplayName()", containing_type: "VeryLongNamespace.Type", file_path: "/test/OtherName.cs" };
  assert.equal(domain.methodLabel(method), "GetOrder(int, string)");
  assert.deepEqual(estimateNodeSize(method), estimateNodeSize({ ...method, display_name: "Different", file_path: "/x.cs" }));
  assert.deepEqual(estimateNodeSize({ ...method, containing_type: "AnEvenLongerNamespace.WithAReallyLongClassName" }), { width: layout.METHOD_CARD_WIDTH, height: 60 });
  assert.deepEqual(estimateNodeSize({ ...method, arguments: "(AReallyLongParameterType, AnotherLongParameterType)" }), { width: layout.METHOD_CARD_WIDTH, height: 60 });
  assert.equal(domain.methodLabel({ ...method, signature: "GetOrder(int orderId, string customerName)" }), "GetOrder(int orderId, string customerName)");
  assert.equal(domain.methodLabel({ ...method, arguments: "()" }), "GetOrder()");
});
const graph = {
  methods: Object.fromEntries(["A", "B", "C"].map(id => [id, { id }])),
  edges: [
    { source: "A", target: "B", kind: "calls" },
    { source: "A", target: "B", kind: "dispatches" },
    { source: "B", target: "C", kind: "implements" },
  ],
};
test("runtime edges have distinct IDs and dashed, labelled presentation", () => {
  const edges = toReactFlowEdges(graph);
  assert.equal(new Set(edges.map(e => e.id)).size, 3);
  assert.equal(edges[0].label, undefined);
  assert.equal(edges[0].style.strokeDasharray, undefined);
  assert.equal(edges[1].label, "dispatches");
  assert.equal(edges[2].label, "implements");
  assert.equal(edges[1].style.strokeDasharray, "5 4");
});
test("selection highlighting preserves inferred-edge styling", () => {
  const edges = toReactFlowEdges(graph);
  const selected = applySelection([], edges, "C", graph).edges;
  assert.equal(selected[0].style.strokeDasharray, undefined);
  assert.equal(selected[1].style.strokeDasharray, "5 4");
  assert.equal(selected[2].style.strokeDasharray, "5 4");
  assert.equal(selected[2].data.role, "caller");
});

test("all diff changes share the configured violet and affected callers use pink without restyling edges", () => {
  const { GRAPH_COLORS } = load("graph/colors.ts");
  const adapter = load("graph/adapter.ts", name => name === "./colors" ? { GRAPH_COLORS }
    : name === "./positioning" ? layout : name === "../domain/executionFlow" ? load("domain/executionFlow.ts") : domain);
  const nodes = ["Added", "Modified", "Removed", "Caller", "Context"].map(id => ({ id, data: { role: id === "Modified" ? "selected" : "caller", classColor: "old" } }));
  const edges = toReactFlowEdges(graph);
  const result = adapter.applyDiff(nodes, edges, { node_changes: { Added: "added", Modified: "modified", Removed: "removed" }, affected_ids: ["Caller"], edge_changes: { [edges[0].id]: "removed" } });
  for (const id of ["Added", "Modified", "Removed"]) assert.equal(result.nodes.find(n => n.id === id).data.classColor, GRAPH_COLORS.changed);
  assert.equal(result.nodes.find(n => n.id === "Caller").data.classColor, GRAPH_COLORS.affectedCaller);
  assert.equal(result.nodes.find(n => n.id === "Caller").data.role, "default");
  assert.equal(result.nodes.find(n => n.id === "Modified").data.role, "selected");
  assert.equal(result.edges, edges); assert.deepEqual(result.edges, edges);
});
