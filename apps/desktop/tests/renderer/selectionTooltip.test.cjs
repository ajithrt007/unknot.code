const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");
function load(name, imports = {}) {
  const exports = {};
  const compiled = ts.transpileModule(fs.readFileSync(path.join(__dirname, `../../src/explanations/${name}.ts`), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  new Function("exports", "require", compiled)(exports, name => imports[name]);
  return exports;
}
const { attachSelectionTooltip } = load("selectionTooltip", { "./session": load("session") });

function fixture(t) {
  const previous = { document: global.document, setTimeout: global.setTimeout, clearTimeout: global.clearTimeout };
  const timers = new Map();
  let timerId = 0;
  global.setTimeout = (callback, delay) => { timers.set(++timerId, { callback, delay }); return timerId; };
  global.clearTimeout = id => timers.delete(id);
  class Element {
    style = {}; children = []; textContent = "";
    setAttribute() {}
    replaceChildren(...children) { this.children = children; }
  }
  global.document = { createElement: () => new Element() };
  t.after(() => Object.assign(global, previous));
  const listeners = {}, calls = [], cancellations = [], responses = [];
  let selection = { startLineNumber: 3, startColumn: 5, endLineNumber: 4, endColumn: 9, isEmpty: () => false };
  const model = { getValueInRange: () => "Helper();\nreturn x;" };
  const editor = {
    widget: null, layouts: 0, disposed: 0,
    addContentWidget(widget) { this.widget = widget; },
    removeContentWidget() { this.widget = null; },
    layoutContentWidget() { this.layouts++; },
    getSelection: () => selection, getSelections: () => [selection], getModel: () => model,
    getLayoutInfo: () => ({ contentWidth: 300 }),
  };
  for (const name of ["onDidChangeCursorSelection", "onDidChangeModelContent", "onDidChangeModel", "onDidScrollChange", "onDidLayoutChange", "onKeyDown"]) {
    editor[name] = callback => { listeners[name] = callback; return { dispose: () => { editor.disposed++; delete listeners[name]; } }; };
  }
  const dispose = attachSelectionTooltip(editor, { editor: { ContentWidgetPositionPreference: { ABOVE: 1, BELOW: 2 } }, KeyCode: { Escape: 9 } },
    { project_id: "p", id: "m", revision: "r", source_version: "v" }, 20, {
      explainSelection: request => { calls.push(request); return new Promise(resolve => responses.push(resolve)); },
      cancelExplanation: async id => { cancellations.push(id); },
    });
  return { editor, listeners, calls, cancellations, responses, dispose, timers,
    select: value => { selection = value; listeners.onDidChangeCursorSelection(); },
    fire: () => { const pending = [...timers.values()]; timers.clear(); for (const timer of pending) timer.callback(); } };
}
const tick = () => Promise.resolve().then(() => Promise.resolve());

test("tooltip waits one second, maps method-relative coordinates, renders rows and repositions", async t => {
  const f = fixture(t);
  assert.equal(f.timers.size, 1, "An existing selection starts its dwell timer on attachment");
  f.listeners.onDidChangeCursorSelection();
  assert.equal(f.calls.length, 0);
  assert.equal([...f.timers.values()][0].delay, 1000);
  f.listeners.onDidChangeCursorSelection();
  assert.equal(f.timers.size, 1);
  f.fire();
  assert.deepEqual(f.calls[0].selection, { start_line: 22, start_column: 5, end_line: 23, end_column: 9 });
  assert.deepEqual(f.editor.widget.getPosition().preference, [1, 2]);
  f.responses[0]({ request_id: f.calls[0].request_id, lines: ["Calls the helper.", "Returns a value."] });
  await tick();
  assert.deepEqual(f.editor.widget.getDomNode().children.map(row => row.textContent), ["Calls the helper.", "Returns a value."]);
  const previous = f.editor.layouts;
  f.listeners.onDidScrollChange(); f.listeners.onDidLayoutChange();
  assert.equal(f.editor.layouts, previous + 2);
  assert.equal(f.editor.widget.getDomNode().style.maxWidth, "276px");
  assert.equal(f.editor.widget.getDomNode().style.width, "276px");
  f.dispose();
  assert.equal(f.editor.disposed, 6); assert.equal(f.editor.widget, null);
});

test("Escape, source change and cleanup cancel requests and suppress late tooltip results", async t => {
  const f = fixture(t);
  f.listeners.onDidChangeCursorSelection(); f.fire();
  const widget = f.editor.widget;
  f.listeners.onKeyDown({ keyCode: 9 });
  assert.equal(widget.getPosition(), null);
  f.responses[0]({ request_id: f.calls[0].request_id, lines: ["Late.", "Late."] });
  await tick();
  assert.equal(widget.getDomNode().children.length, 0);
  f.listeners.onDidChangeCursorSelection(); f.fire();
  f.listeners.onDidChangeModelContent();
  assert.equal(widget.getPosition(), null);
  f.listeners.onDidChangeCursorSelection(); f.fire();
  f.dispose();
  assert.equal(f.cancellations.length, 3);
  f.responses[1]({ request_id: f.calls[1].request_id, lines: ["Old source.", "Old source."] });
  f.responses[2]({ request_id: f.calls[2].request_id, lines: ["Hidden.", "Hidden."] });
  await tick();
  assert.equal(widget.getDomNode().children.length, 0);
});
