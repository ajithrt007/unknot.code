const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");
const tick = () => new Promise(resolve => setImmediate(resolve));
function load(name, dependencies) {
  const exports = {};
  const output = ts.transpileModule(fs.readFileSync(path.join(__dirname, `../../src/explanations/${name}.ts`), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  new Function("exports", "require", output)(exports, name => dependencies[name]);
  return exports;
}
function runtime() {
  const slots = [], effects = [];
  let index = 0, dirty = true, render, value;
  const same = (a, b) => a && b && a.length === b.length && a.every((item, i) => Object.is(item, b[i]));
  const react = {
    useState(initial) {
      const slot = slots[index] ??= { value: initial }; index++;
      return [slot.value, next => { slot.value = typeof next === "function" ? next(slot.value) : next; dirty = true; }];
    },
    useEffect(callback, deps) {
      const slot = slots[index] ??= {}; index++;
      if (!same(slot.deps, deps)) { slot.deps = deps; effects.push(() => { slot.cleanup?.(); slot.cleanup = callback(); }); }
    },
  };
  return { react, setRender(callback) { render = callback; dirty = true; },
    flush() {
      for (let turns = 0; dirty || effects.length; turns++) {
        assert.ok(turns < 100, "Hook must settle");
        if (dirty) { dirty = false; index = 0; value = render(); }
        effects.splice(0).forEach(effect => effect());
      }
      return value;
    },
    dispose() { slots.forEach(slot => slot.cleanup?.()); },
  };
}
async function fixture(t, initialEnabled = true, ready = true) {
  const rt = runtime(), requests = [], cancellations = [], attachments = [], statusChecks = [];
  let aiEnabled = initialEnabled;
  let setupListener;
  const { ExplanationSession } = load("session", {});
  let context = { project_id: "p", id: "first", revision: "r", source_version: "v" };
  const hook = load("useExplanations", {
    react: rt.react,
    "../api/client": { backend: {
      explanationStatus: async () => { statusChecks.push(true); return { enabled: true, ready, error: null }; },
      onAISetupState: listener => { setupListener = listener; return () => { setupListener = undefined; }; },
      explainMethod: request => new Promise(resolve => requests.push({ request, resolve })),
      cancelExplanation: async id => { cancellations.push(id); },
    } },
    "./session": { ExplanationSession },
    "./selectionTooltip": { attachSelectionTooltip: (...args) => {
      const attachment = { args, disposed: false }; attachments.push(attachment);
      return () => { attachment.disposed = true; };
    } },
  }).useExplanations;
  const editor = {}, monaco = {};
  const render = () => hook(context, editor, monaco, 1, true, aiEnabled);
  rt.setRender(render); rt.flush(); await tick(); rt.flush();
  t.after(() => rt.dispose());
  return { rt, requests, cancellations, attachments, statusChecks, setup(next) { setupListener?.(next); }, setAI(enabled) { aiEnabled = enabled; rt.setRender(render); }, change(next) { context = next; rt.setRender(render); } };
}

test("failed summaries can retry the same method without navigating away", async t => {
  const f = await fixture(t);
  assert.equal(f.requests.length, 1);
  const first = f.requests[0];
  first.resolve({ request_id: first.request.request_id, error: { code: "invalid_output", message: "Invalid output" } });
  await tick();
  const failed = f.rt.flush();
  assert.equal(failed.error, "Invalid output");
  failed.retry();
  assert.equal(f.rt.flush().loading, true);
  assert.equal(f.requests.length, 2);
  const retry = f.requests[1];
  assert.equal(retry.request.id, first.request.id);
  assert.notEqual(retry.request.request_id, first.request.request_id);
  retry.resolve({ request_id: retry.request.request_id, lines: ["Explains the method.", "Describes its result."] });
  await tick();
  assert.deepEqual(f.rt.flush().lines, ["Explains the method.", "Describes its result."]);
});

test("navigation clears stale summaries and disposes selection listeners", async t => {
  const f = await fixture(t);
  const old = f.requests[0];
  f.change({ project_id: "p", id: "second", revision: "r", source_version: "v" });
  assert.equal(f.rt.flush().loading, true);
  assert.ok(f.cancellations.includes(old.request.request_id));
  assert.equal(f.attachments[0].disposed, true);
  old.resolve({ request_id: old.request.request_id, lines: ["Old.", "Old."] });
  await tick();
  assert.equal(f.rt.flush().loading, true);
  f.change(null); f.rt.flush();
  assert.ok(f.attachments.every(attachment => attachment.disposed));
});


test("off hides both AI features, performs no requests, and ignores late responses after opt-out", async t => {
  const f = await fixture(t, false);
  assert.equal(f.rt.flush(), null);
  assert.equal(f.statusChecks.length, 0);
  assert.equal(f.requests.length, 0);
  assert.equal(f.attachments.length, 0);
  f.setAI(true); f.rt.flush(); await tick();
  assert.equal(f.rt.flush().loading, true);
  assert.equal(f.requests.length, 1);
  assert.equal(f.attachments.length, 1);
  const pending = f.requests[0];
  f.setAI(false);
  assert.equal(f.rt.flush(), null);
  assert.equal(f.attachments[0].disposed, true);
  assert.ok(f.cancellations.includes(pending.request.request_id));
  pending.resolve({ request_id: pending.request.request_id, lines: ["Late.", "Late."] });
  await tick();
  assert.equal(f.rt.flush(), null);
  f.setAI(true); f.rt.flush(); await tick(); f.rt.flush();
  assert.equal(f.requests.length, 2);
});

test("downloads suppress requests and readiness automatically activates both explanation paths", async t => {
  const f = await fixture(t, true, false);
  assert.equal(f.rt.flush(), null);
  assert.equal(f.requests.length, 0);
  assert.equal(f.attachments.length, 0);
  f.setup({ enabled: true, status: "downloading", error: null }); f.rt.flush();
  assert.equal(f.requests.length, 0);
  f.setup({ enabled: true, status: "ready", error: null }); f.rt.flush();
  assert.equal(f.requests.length, 1);
  assert.equal(f.attachments.length, 1);
  f.setup({ enabled: true, status: "ready", error: null }); f.rt.flush();
  assert.equal(f.requests.length, 1, "unchanged setup events do not restart inference");
  f.setup({ enabled: false, status: "removing", error: null });
  assert.equal(f.rt.flush(), null);
  assert.ok(f.cancellations.includes(f.requests[0].request.request_id));
});
