const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");

const filename = path.join(__dirname, "../../src/workspace/panelLayout.ts");
const compiled = ts.transpileModule(fs.readFileSync(filename, "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const moduleExports = {};
new Function("exports", compiled)(moduleExports);
const { defaultPanelLayout, readPanelLayout, writePanelLayout, layoutStorageKey,
  fitPanelWidths, panelResizeBounds, dividerWidth, graphMinimum } = moduleExports;

function storage(initial = null) {
  const values = new Map(initial === null ? [] : [[layoutStorageKey, initial]]);
  return {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
  };
}

test("shared layout restores widths and visibility across independent loads", () => {
  const saved = storage();
  assert.deepEqual(readPanelLayout(saved), defaultPanelLayout);
  const layout = { explorerOpen: false, editorOpen: true, explorerWidth: 320, editorWidth: 620 };
  writePanelLayout(saved, layout);
  assert.deepEqual(readPanelLayout(saved), layout);
  assert.deepEqual(readPanelLayout(saved), layout);
});

test("layout from before the rename remains available", () => {
  const layout = { explorerOpen: false, editorOpen: true, explorerWidth: 320, editorWidth: 620 };
  const values = new Map([["codegraph:layout:v1", JSON.stringify(layout)]]);
  const saved = { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
  assert.deepEqual(readPanelLayout(saved), layout);
  writePanelLayout(saved, defaultPanelLayout);
  assert.deepEqual(readPanelLayout(saved), defaultPanelLayout);
});

test("invalid storage falls back per field and enforces panel minimums", () => {
  for (const value of ["{", "null", "3", '"text"', "[]"]) {
    assert.deepEqual(readPanelLayout(storage(value)), defaultPanelLayout);
  }
  assert.deepEqual(readPanelLayout(storage(JSON.stringify({
    explorerOpen: "false", editorOpen: false, explorerWidth: -30, editorWidth: "500",
  }))), { ...defaultPanelLayout, editorOpen: false });
  assert.deepEqual(readPanelLayout(storage('{"explorerWidth":1,"editorWidth":1}')),
    { ...defaultPanelLayout, explorerWidth: 180, editorWidth: 280 });
  assert.equal(readPanelLayout(storage('{"explorerWidth":1e999}')).explorerWidth, 270);
});

test("unavailable storage does not prevent reading or writing preferences", () => {
  const unavailable = {
    getItem: () => { throw new Error("blocked"); },
    setItem: () => { throw new Error("quota"); },
  };
  assert.deepEqual(readPanelLayout(unavailable), defaultPanelLayout);
  assert.doesNotThrow(() => writePanelLayout(unavailable, defaultPanelLayout));
});

test("editor overlay leaves explorer and canvas widths unchanged", () => {
  for (const workspaceWidth of [500, 800, 1280]) {
    for (const explorerOpen of [true, false]) {
      const layout = { ...defaultPanelLayout, explorerOpen };
      const open = fitPanelWidths(layout, workspaceWidth);
      const closed = fitPanelWidths({ ...layout, editorOpen: false }, workspaceWidth);
      const resized = fitPanelWidths({ ...layout, editorWidth: 1200 }, workspaceWidth);
      assert.equal(open.explorer, closed.explorer);
      assert.equal(open.explorer, resized.explorer);
      assert.equal(closed.editor, 0);
      assert.ok(workspaceWidth - open.explorer - Number(explorerOpen) * dividerWidth >= graphMinimum);
      assert.ok(workspaceWidth - open.explorer - open.editor
        - (Number(explorerOpen) + 1) * dividerWidth >= graphMinimum - dividerWidth);
    }
  }
  assert.deepEqual(fitPanelWidths(defaultPanelLayout, 1280), { explorer: 270, editor: 530 });
});

test("resize bounds preserve graph space without coupling explorer to editor", () => {
  assert.deepEqual(panelResizeBounds("explorer", defaultPanelLayout, 800), { min: 180, max: 554 });
  assert.deepEqual(panelResizeBounds("explorer", { ...defaultPanelLayout, editorOpen: false }, 800),
    { min: 180, max: 554 });
  assert.deepEqual(panelResizeBounds("editor", defaultPanelLayout, 800), { min: 278, max: 278 });
  assert.deepEqual(panelResizeBounds("editor", { ...defaultPanelLayout, explorerOpen: false }, 800),
    { min: 280, max: 554 });
});
