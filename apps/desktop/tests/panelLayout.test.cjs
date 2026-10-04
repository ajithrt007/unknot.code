const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");

const filename = path.join(__dirname, "../src/workspace/panelLayout.ts");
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

test("panels shrink proportionally above their minima at 800px", () => {
  const layout = { ...defaultPanelLayout };
  const widths = fitPanelWidths(layout, 800);
  assert.ok(Math.abs(widths.explorer + widths.editor - 548) < 1e-8);
  assert.ok(widths.explorer >= 180);
  assert.ok(widths.editor >= 280);
  assert.ok(Math.abs((widths.explorer - 180) / 90 - (widths.editor - 280) / 250) < 1e-8);
  assert.deepEqual(layout, defaultPanelLayout);
  assert.deepEqual(fitPanelWidths(layout, 1280), { explorer: 270, editor: 530 });
});

test("all visibility combinations leave graph space and hidden panels occupy zero", () => {
  for (const explorerOpen of [true, false]) {
    for (const editorOpen of [true, false]) {
      const layout = { ...defaultPanelLayout, explorerOpen, editorOpen, explorerWidth: 900, editorWidth: 1200 };
      const widths = fitPanelWidths(layout, 800);
      const handles = (Number(explorerOpen) + Number(editorOpen)) * dividerWidth;
      assert.ok(800 - handles - widths.explorer - widths.editor >= graphMinimum - 1e-8);
      assert.ok(explorerOpen ? widths.explorer >= 180 : widths.explorer === 0);
      assert.ok(editorOpen ? widths.editor >= 280 : widths.editor === 0);
    }
  }
});

test("resize bounds protect the other panel and expand when it is hidden", () => {
  const widths = fitPanelWidths(defaultPanelLayout, 800);
  const left = panelResizeBounds("explorer", defaultPanelLayout, 800);
  const right = panelResizeBounds("editor", defaultPanelLayout, 800);
  assert.equal(left.min, 180);
  assert.equal(right.min, 280);
  assert.ok(Math.abs(left.max + widths.editor + 12 + 240 - 800) < 1e-8);
  assert.ok(Math.abs(right.max + widths.explorer + 12 + 240 - 800) < 1e-8);
  assert.deepEqual(panelResizeBounds("explorer", { ...defaultPanelLayout, editorOpen: false }, 800),
    { min: 180, max: 554 });
  assert.deepEqual(panelResizeBounds("editor", { ...defaultPanelLayout, explorerOpen: false }, 800),
    { min: 280, max: 554 });
});

test("previews narrower than the panel minima do not overflow", () => {
  const widths = fitPanelWidths(defaultPanelLayout, 500);
  assert.ok(widths.explorer >= 0 && widths.editor >= 0);
  assert.ok(Math.abs(widths.explorer + widths.editor + 12 + 240 - 500) < 1e-8);
});
