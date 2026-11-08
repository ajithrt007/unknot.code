const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");

function load(relative, requireModule) {
  const filename = path.join(__dirname, "../src", relative);
  const compiled = ts.transpileModule(fs.readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const exports = {};
  new Function("exports", "require", compiled)(exports, requireModule);
  return exports;
}
const domain = load("domain/method.ts");
const layout = load("graph/layout.ts");
const { toReactFlowEdges, applySelection, estimateNodeSize } = load("graph/adapter.ts", name => {
  if (name === "./layout") return layout;
  if (name === "../domain/executionFlow") return load("domain/executionFlow.ts");
  assert.equal(name, "../domain/method"); return domain;
});

test("graph labels use stored name and arguments; size estimates also include the type heading", () => {
  const method = { id: "qualified-id", name: "GetOrder", arguments: "(int, string)",
    display_name: "Unrelated.DisplayName()", containing_type: "VeryLongNamespace.Type", file_path: "/test/OtherName.cs" };
  assert.equal(domain.methodLabel(method), "GetOrder(int, string)");
  assert.deepEqual(estimateNodeSize(method), estimateNodeSize({ ...method, display_name: "Different", file_path: "/x.cs" }));
  assert.ok(estimateNodeSize({ ...method, containing_type: "AnEvenLongerNamespace.WithAReallyLongClassName" }).width > estimateNodeSize(method).width);
  assert.ok(estimateNodeSize({ ...method, arguments: "(AReallyLongParameterType, AnotherLongParameterType)" }).width > estimateNodeSize(method).width);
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
