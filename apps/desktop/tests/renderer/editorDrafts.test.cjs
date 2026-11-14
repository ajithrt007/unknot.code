const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");

// Exercise the exact renderer draft model without a DOM or Monaco dependency.
const filename = path.join(__dirname, "../../src/workspace/editorDrafts.ts");
const compiled = ts.transpileModule(fs.readFileSync(filename, "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const moduleExports = {};
new Function("exports", compiled)(moduleExports);
const { EditorDrafts } = moduleExports;

test("drafts survive background source revisions and inactive editor mounts", () => {
  const drafts = new EditorDrafts();
  drafts.set("a", "method", "unsaved", "original");
  drafts.set("b", "other", "other draft", "original");
  assert.equal(drafts.get("a", "method"), "unsaved");
  assert.equal(drafts.get("b", "other"), "other draft");
  assert.equal(drafts.get("a", "different method"), undefined);
});
test("save acknowledgement cannot clear edits made during an earlier save", () => {
  const drafts = new EditorDrafts();
  drafts.set("a", "method", "first edit", "original");
  drafts.set("a", "method", "second edit", "original");
  drafts.saved("a", "method", "first edit");
  assert.equal(drafts.get("a", "method"), "second edit");
  drafts.saved("a", "method", "second edit");
  assert.equal(drafts.get("a", "method"), undefined);
});
test("reverting an edit or closing a project clears only its own draft", () => {
  const drafts = new EditorDrafts();
  drafts.set("a", "method", "", "original");
  assert.equal(drafts.get("a", "method"), "");
  drafts.set("a", "method", "original", "original");
  assert.equal(drafts.get("a", "method"), undefined);
  drafts.set("a", "method", "edit", "original");
  drafts.set("b", "method", "edit", "original");
  drafts.clear("a");
  assert.equal(drafts.get("b", "method"), "edit");
});
test("reverting while a save is in flight remains a draft until restoration saves", () => {
  const drafts = new EditorDrafts();
  drafts.set("a", "method", "original", "original", true);
  drafts.saved("a", "method", "previous edit");
  assert.equal(drafts.get("a", "method"), "original");
  drafts.saved("a", "method", "original");
  assert.equal(drafts.get("a", "method"), undefined);
});
