const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");
const cleanups = [];
const exportsForTest = {};
new Function("exports", "require", ts.transpileModule(fs.readFileSync(path.join(__dirname, "../../src/components/MethodDiffEditor.tsx"), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
}).outputText)(exportsForTest, name => {
  if (name === "react") return { useRef: value => ({ current: value }), useEffect: effect => cleanups.push(effect()) };
  if (name === "@monaco-editor/react") return { DiffEditor: "DiffEditor" };
  if (name === "react/jsx-runtime") return { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }) };
  throw new Error(name);
});
function find(tree, type) {
  if (tree?.type === type) return tree;
  if (typeof tree?.type === "function") return find(tree.type(tree.props), type);
  for (const child of [].concat(tree?.props?.children ?? [])) { const result = child && typeof child === "object" ? find(child, type) : null; if (result) return result; }
  return null;
}
const comparison = change => ({ comparison_id: "one", baseline_sha: "abcdef123456", change,
  original: change === "added" ? null : { code: "void Before() {}", start_line: 8, version: "base" },
  modified: change === "removed" ? null : { code: "void After() {}", start_line: 15, version: "now" } });
const render = props => exportsForTest.MethodDiffEditor({ method: { id: "C.Method", fully_qualified_name: "C.Method()" }, comparison: comparison("modified"), pending: false, failed: false, ...props });

test("the Git code viewer compares both snapshots and uses empty sides for additions/removals", () => {
  for (const change of ["added", "modified", "removed"]) {
    const source = comparison(change); const editor = find(render({ comparison: source }), "DiffEditor");
    assert.equal(editor.props.original, source.original?.code ?? ""); assert.equal(editor.props.modified, source.modified?.code ?? "");
    assert.equal(editor.props.options.readOnly, true); assert.equal(editor.props.options.originalEditable, false);
    assert.equal(editor.props.options.quickSuggestions, false); assert.equal(editor.props.onChange, undefined);
    assert.equal(editor.props.options.useInlineViewWhenSpaceIsLimited, true);
    assert.notEqual(editor.props.originalModelPath, editor.props.modifiedModelPath);
  }
});

test("each selected method keeps baseline and saved gutters at their own file line numbers", () => {
  for (const [original, modified] of [[8, 15], [23, 50]]) {
    const editor = find(render({ comparison: { ...comparison("modified"),
      original: { code: "old", start_line: original }, modified: { code: "new", start_line: modified } } }), "DiffEditor");
    let before, after;
    editor.props.onMount({ getOriginalEditor: () => ({ updateOptions: options => before = options }),
      getModifiedEditor: () => ({ updateOptions: options => after = options }) });
    assert.equal(before.lineNumbers(1), String(original)); assert.equal(after.lineNumbers(1), String(modified));
  }
});

test("unmount detaches the diff model before releasing either snapshot", () => {
  const editor = find(render({}), "DiffEditor"); const order = [];
  const model = { original: { dispose: () => order.push("original") }, modified: { dispose: () => order.push("modified") } };
  editor.props.onMount({ getOriginalEditor: () => ({ updateOptions() {} }), getModifiedEditor: () => ({ updateOptions() {} }),
    getModel: () => model, setModel: value => { assert.equal(value, null); order.push("detach"); } });
  assert.equal(editor.props.keepCurrentOriginalModel, true); assert.equal(editor.props.keepCurrentModifiedModel, true);
  cleanups.at(-1)(); assert.deepEqual(order, ["detach", "original", "modified"]);
});

test("pending or failed comparisons never render old source models", () => {
  assert.equal(find(render({ pending: true }), "DiffEditor"), null);
  assert.equal(find(render({ failed: true }), "DiffEditor"), null);
  assert.equal(find(render({ comparison: null }), "DiffEditor"), null);
});
