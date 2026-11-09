const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");
const loaded = {};
new Function("exports", ts.transpileModule(fs.readFileSync(path.join(__dirname, "../../src/editor/semantics.ts"), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText)(loaded);
const { snippetRange, encodeSemanticTokens, attachSemantics, semanticKinds } = loaded;
const span = (line, start, end) => ({ start_line: line, start_column: start, end_line: line, end_column: end });
const source = {
  code: '    void Run() {\n      var text = "😀"; Helper(text);\n    }', start_line: 40, version: "hash",
  editor_metadata: { version: 1, tokens: [{ ...span(40, 10, 13), kind: "method" }, { ...span(41, 24, 30), kind: "method" }],
    references: [{ ...span(41, 24, 30), target_id: "exact-overload" }] },
};
test("file coordinates preserve first-line indentation and UTF-16 columns", () => {
  assert.deepEqual(snippetRange(span(40, 10, 13), source), { startLineNumber: 1, startColumn: 10, endLineNumber: 1, endColumn: 13 });
  const range = snippetRange(span(41, 24, 30), source);
  assert.equal(source.code.split("\n")[range.startLineNumber - 1].slice(range.startColumn - 1, range.endColumn - 1), "Helper");
  for (const bad of [span(39, 1, 2), span(43, 1, 2), span(40, 0, 2), span(40, 10, 100), span(40, 13, 10)]) assert.equal(snippetRange(bad, source), null);
  assert.deepEqual([...encodeSemanticTokens(source)], [0, 9, 3, semanticKinds.indexOf("method"), 0, 1, 23, 6, semanticKinds.indexOf("method"), 0]);
  assert.equal(encodeSemanticTokens({ ...source, editor_metadata: undefined }).length, 0);
});

test("modifier clicks navigate exact ranges only; handlers/providers dispose between sources", t => {
  const previousWindow = global.window;
  const windowHandlers = new Map();
  global.window = { addEventListener: (name, callback) => windowHandlers.set(name, callback), removeEventListener: name => windowHandlers.delete(name) };
  t.after(() => { global.window = previousWindow; });
  const handlers = new Map(), navigations = [];
  let provider, disposed = 0, marks = [];
  const model = {};
  const editor = {
    getModel: () => model,
    createDecorationsCollection: () => ({ set: next => { marks = next; }, clear: () => { marks = []; } }),
  };
  for (const name of ["onMouseMove", "onMouseLeave", "onMouseDown"]) editor[name] = callback => {
    handlers.set(name, callback); return { dispose: () => handlers.delete(name) };
  };
  const monaco = {
    editor: { defineTheme() {}, setTheme() {}, MouseTargetType: { CONTENT_TEXT: 6 } },
    languages: { registerDocumentSemanticTokensProvider: (_language, next) => { provider = next; return { dispose: () => disposed++ }; } },
  };
  const cleanup = attachSemantics(editor, monaco, source, id => navigations.push(id));
  assert.equal(provider.provideDocumentSemanticTokens({}), null);
  assert.ok(provider.provideDocumentSemanticTokens(model).data.length);
  const mouse = (column, options = {}) => ({ target: { type: 6, position: { lineNumber: 2, column } }, event: { leftButton: true, preventDefault() {}, ...options } });
  handlers.get("onMouseDown")(mouse(24));
  handlers.get("onMouseDown")(mouse(30, { ctrlKey: true })); // Exclusive end.
  handlers.get("onMouseDown")(mouse(32, { ctrlKey: true })); // Argument.
  handlers.get("onMouseDown")(mouse(24, { ctrlKey: true, leftButton: false }));
  assert.deepEqual(navigations, []);
  handlers.get("onMouseDown")(mouse(25, { ctrlKey: true }));
  handlers.get("onMouseDown")(mouse(25, { metaKey: true }));
  assert.deepEqual(navigations, ["exact-overload", "exact-overload"]);
  handlers.get("onMouseMove")(mouse(25));
  windowHandlers.get("keydown")({ ctrlKey: true }); assert.equal(marks.length, 1);
  windowHandlers.get("keyup")({ ctrlKey: false }); assert.equal(marks.length, 0);
  handlers.get("onMouseMove")(mouse(25, { metaKey: true })); assert.equal(marks.length, 1);
  windowHandlers.get("blur")(); assert.equal(marks.length, 0);
  cleanup(); assert.equal(disposed, 1); assert.equal(handlers.size, 0); assert.equal(windowHandlers.size, 0);
  const remove = attachSemantics(editor, monaco, { ...source, editor_metadata: undefined }, id => navigations.push(id));
  handlers.get("onMouseDown")(mouse(25, { ctrlKey: true }));
  assert.equal(navigations.length, 2); remove();
});
