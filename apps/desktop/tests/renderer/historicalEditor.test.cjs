const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");

test("a reused Monaco editor cannot complete or draft historical source", async () => {
  const slots = []; let index = 0; let provider; let completions = 0; let drafts = 0;
  const react = {
    useRef(value) { return slots[index++] ?? (slots[index - 1] = { current: value }); },
    useState(value) { const slot = slots[index++] ?? (slots[index - 1] = { value }); return [slot.value, next => { slot.value = next; }]; },
    useEffect() {}, useLayoutEffect() {},
  };
  const backend = { async completeMethodName() { completions++; return [{ name: "Root", display_name: "Root()", fully_qualified_name: "C.Root()" }]; } };
  const exports = {};
  const code = ts.transpileModule(fs.readFileSync(path.join(__dirname, "../../src/components/MethodEditor.tsx"), "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  new Function("exports", "require", code)(exports, name => {
    if (name === "../editor/semantics") return { defineCodeTheme() {}, snippetRange() {}, attachSemantics() {} };
    if (name === "../explanations/useExplanations") return { useExplanations: () => null };
    if (name === "./ToolbarIcon") return { ToolbarIcon: "ToolbarIcon" };
    if (name === "react") return react;
    if (name === "react/jsx-runtime") return { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }) };
    if (name === "@monaco-editor/react") return { __esModule: true, default: "Editor" };
    if (name === "../api/client") return { backend };
    throw new Error(name);
  });
  const props = { method: { id: "Root", fully_qualified_name: "C.Root()" }, source: { code: "void Root() {}", start_line: 1, version: "v1" },
    projectId: "p", draft: null, onDraft() { drafts++; }, onSave() {}, onReload() {} };
  const find = tree => {
    if (tree?.type === "Editor") return tree;
    const children = tree?.props?.children;
    for (const child of Array.isArray(children) ? children : [children]) {
      if (child && typeof child === "object") { const found = find(child); if (found) return found; }
    }
    return null;
  };
  const render = changes => { index = 0; return find(exports.MethodEditor({ ...props, ...changes })); };
  const model = { getWordUntilPosition: () => ({ word: "Root", startColumn: 1, endColumn: 5 }) };
  const current = render();
  current.props.onMount({ getModel: () => model, onDidDispose() {} }, { languages: { CompletionItemKind: { Method: 1 },
    registerCompletionItemProvider(_language, callbacks) { provider = callbacks; return { dispose() {} }; } } });
  const complete = () => provider.provideCompletionItems(model, { lineNumber: 1 }, null, { isCancellationRequested: false });
  assert.equal((await complete()).suggestions.length, 1);
  const historical = render({ baselineLabel: "Removed · baseline abc", method: { id: "baseline:base:Old", fully_qualified_name: "C.Old()" } });
  assert.equal(historical.props.options.readOnly, true);
  assert.deepEqual((await complete()).suggestions, []);
  assert.equal(completions, 1);
  historical.props.onChange("edited historical source"); assert.equal(drafts, 0);
  render();
  assert.equal((await complete()).suggestions.length, 1);
  assert.equal(completions, 2);
  let resolve;
  backend.completeMethodName = () => new Promise(done => { resolve = done; });
  const pending = complete();
  render({ baselineLabel: "Removed · baseline abc" });
  resolve([{ name: "Root", display_name: "Root()", fully_qualified_name: "C.Root()" }]);
  assert.deepEqual((await pending).suggestions, [], "late live completions cannot reach historical source");
});
