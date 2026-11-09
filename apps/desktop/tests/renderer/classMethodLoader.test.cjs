const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");

const filename = path.join(__dirname, "../../src/workspace/classMethodLoader.ts");
const compiled = ts.transpileModule(fs.readFileSync(filename, "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const moduleExports = {};
new Function("exports", compiled)(moduleExports);
const { ClassMethodLoader } = moduleExports;
const tick = () => new Promise(resolve => setImmediate(resolve));

function fixture() {
  const requests = [];
  const loaded = [];
  const errors = [];
  let active = 0;
  let peak = 0;
  const loader = new ClassMethodLoader(id => {
    active++;
    peak = Math.max(peak, active);
    return new Promise((resolve, reject) => requests.push({ id, resolve, reject }))
      .finally(() => active--);
  }, (id, methods) => loaded.push({ id, methods }), (id, error) => errors.push({ id, error }));
  return { loader, requests, loaded, errors, peak: () => peak };
}

test("expand all limits parallel loads to four without duplicate requests", async () => {
  const f = fixture();
  const ids = new Set(Array.from({ length: 10 }, (_, i) => `class${i}`));
  f.loader.setExpanded(ids);
  f.loader.setExpanded(ids);
  await tick();
  assert.equal(f.requests.length, 4);
  for (let i = 0; i < 10; i++) {
    f.requests[i].resolve([]);
    await tick();
  }
  assert.equal(f.requests.length, 10);
  assert.equal(f.peak(), 4);
  assert.equal(f.loaded.length, 10);
  f.loader.setExpanded(ids);
  await tick();
  assert.equal(f.requests.length, 10);
});

test("collapse all drops queued loads and reopening reuses in-flight and cached methods", async () => {
  const f = fixture();
  const ids = new Set(["a", "b", "c", "d", "e"]);
  f.loader.setExpanded(ids);
  await tick();
  f.loader.setExpanded(new Set());
  f.loader.setExpanded(new Set(["a"]));
  await tick();
  assert.equal(f.requests.length, 4);
  f.loader.setExpanded(new Set());
  f.requests.forEach(request => request.resolve([]));
  await tick();
  assert.equal(f.requests.length, 4);
  f.loader.setExpanded(ids);
  await tick();
  assert.deepEqual(f.requests.map(request => request.id), ["a", "b", "c", "d", "e"]);
  f.requests[4].resolve([]);
  await tick();
});

test("revision disposal ignores late successes and failures and stops queued work", async () => {
  const f = fixture();
  f.loader.setExpanded(new Set(["a", "b", "c", "d", "e"]));
  await tick();
  f.loader.dispose();
  f.requests[0].reject(new Error("old revision"));
  f.requests.slice(1).forEach(request => request.resolve([]));
  await tick();
  assert.equal(f.requests.length, 4);
  assert.deepEqual(f.loaded, []);
  assert.deepEqual(f.errors, []);
  const fresh = fixture();
  fresh.loader.setExpanded(new Set(["a"]));
  await tick();
  assert.equal(fresh.requests.length, 1);
  fresh.requests[0].resolve([{ id: "new method" }]);
  await tick();
  assert.deepEqual(fresh.loaded[0].methods, [{ id: "new method" }]);
});

test("failed classes report an error without retry loops and retry after reopening", async () => {
  const f = fixture();
  f.loader.setExpanded(new Set(["a"]));
  await tick();
  f.requests[0].reject(new Error("load failed"));
  await tick();
  assert.equal(f.errors.length, 1);
  f.loader.setExpanded(new Set(["a"]));
  await tick();
  assert.equal(f.requests.length, 1);
  f.loader.setExpanded(new Set());
  f.loader.setExpanded(new Set(["a"]));
  await tick();
  assert.equal(f.requests.length, 2);
  f.requests[1].resolve([]);
  await tick();
  assert.equal(f.loaded.length, 1);
});
