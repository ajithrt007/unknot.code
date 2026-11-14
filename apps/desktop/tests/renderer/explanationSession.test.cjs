const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");
const file = path.join(__dirname, "../../src/explanations/session.ts");
const exportsObject = {};
new Function("exports", ts.transpileModule(fs.readFileSync(file, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText)(exportsObject);
const { ExplanationSession } = exportsObject;

test("late responses and errors cannot replace a newer selection or a dismissed tooltip", async () => {
  const cancellations = [], applied = [];
  const session = new ExplanationSession(async id => { cancellations.push(id); });
  let resolveA, resolveB, rejectC;
  const a = session.run("a", () => new Promise(resolve => resolveA = resolve), result => applied.push(result));
  const b = session.run("b", () => new Promise(resolve => resolveB = resolve), result => applied.push(result));
  resolveA({ request_id: "a", lines: ["Old.", "Old."] }); await a;
  assert.equal(applied.length, 0);
  resolveB({ request_id: "b", lines: ["New.", "New."] }); await b;
  assert.deepEqual(applied.map(result => result.request_id), ["b"]);
  const c = session.run("c", () => new Promise((_resolve, reject) => rejectC = reject), result => applied.push(result));
  session.cancel(); rejectC(new Error("late error")); await c;
  assert.equal(applied.length, 1);
  assert.deepEqual(cancellations, ["a", "c"]);
  await session.run("d", async () => ({ request_id: "wrong", lines: ["Wrong.", "Wrong."] }), result => applied.push(result));
  assert.equal(applied.length, 1);
});
