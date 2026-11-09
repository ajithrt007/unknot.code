const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");
const dependencies = { react: { useCallback: fn => fn, useEffect() {}, useLayoutEffect() {}, useRef: () => ({ current: null }), useState: value => [value, () => {}] },
  "react/jsx-runtime": { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }) },
  "../workspace/panelLayout": { dividerWidth: 4, fitPanelWidths: () => ({ explorer: 200, editor: 400 }), panelResizeBounds: () => ({}) },
  "../graph/colors": { graphColorVariables: {} } };
for (const name of ["DependencyWarnings", "BranchControls", "ExecutionFlowView", "GraphView", "ClassExplorer", "MethodEditor", "MethodDiffEditor", "SearchPalette", "PanelDivider", "TraversalBreadcrumbs"]) dependencies["./" + name] = { [name]: name };
const exported = {};
new Function("exports", "require", ts.transpileModule(fs.readFileSync(path.join(__dirname, "../../src/components/ProjectWorkspace.tsx"), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
}).outputText)(exported, name => { assert.ok(name in dependencies, name); return dependencies[name]; });
function find(tree, type) {
  if (tree?.type === type) return tree;
  for (const child of [].concat(tree?.props?.children ?? [])) { const result = child && typeof child === "object" ? find(child, type) : null; if (result) return result; }
  return null;
}
function render(view, changes = {}, overrides = {}) {
  const warning = { code: "NU1903", message: "Package warning", file_path: "/test.csproj" };
  const tab = { id: "p", view, loaded: { project_id: "p", revision: "one", graph: { methods: { A: { id: "A" } }, edges: [] }, warnings: [warning] },
    selectedId: "A", git: null, targetRef: "refs/heads/main", diffStatus: "ready", diff: { node_changes: changes, counts: { added: 1, modified: 0, removed: 0 }, baseline_sha: "sha", warnings: [warning] },
    breadcrumbs: [], sourceDiff: { comparison_id: "cmp" }, ...overrides };
  return exported.ProjectWorkspace({ tab, layout: { explorerOpen: true, editorOpen: true } });
}

test("dependency warnings stay hidden in both Git diff modes and remain available in Default", () => {
  assert.ok(find(render("default"), "DependencyWarnings"));
  assert.equal(find(render("diff-uncommitted"), "DependencyWarnings"), null);
  assert.equal(find(render("diff-branch"), "DependencyWarnings"), null);
});

test("only changed selections use the code diff viewer and outdated comparisons clear its payload", () => {
  for (const kind of ["added", "modified", "removed"]) {
    const editor = find(render("diff-branch", { A: kind }), "MethodDiffEditor");
    assert.equal(editor.props.comparison.comparison_id, "cmp");
    assert.equal(find(render("diff-branch", { A: kind }), "MethodEditor"), null);
  }
  assert.ok(find(render("diff-branch"), "MethodEditor"));
  const pending = find(render("diff-branch", { A: "modified" }, { diffStatus: "updating" }), "MethodDiffEditor");
  assert.equal(pending.props.comparison, null); assert.equal(pending.props.pending, true);
});
