const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");
const tick = () => new Promise(resolve => setImmediate(resolve));
function deferred() { let resolve; const promise = new Promise(done => resolve = done); return { promise, resolve }; }

function fixture(t) {
  const slots = [], effects = []; let index = 0, dirty = true, value, listener;
  const same = (a, b) => a && b && a.length === b.length && a.every((item, i) => Object.is(item, b[i]));
  const react = {
    useState(initial) { const slot = slots[index] ??= { value: initial }; index++; return [slot.value, next => { slot.value = typeof next === "function" ? next(slot.value) : next; dirty = true; }]; },
    useCallback(callback, deps) { const slot = slots[index] ??= {}; index++; if (!same(slot.deps, deps)) { slot.deps = deps; slot.callback = callback; } return slot.callback; },
    useEffect(callback, deps) { const slot = slots[index] ??= {}; index++; if (!same(slot.deps, deps)) { slot.deps = deps; effects.push(() => { slot.cleanup?.(); slot.cleanup = callback(); }); } },
  };
  const initial = deferred(), handlers = { retry: async () => ({ revision: 2, status: "checking" }), clear: async () => ({ revision: 2, enabled: false, status: "removing" }) };
  const backend = { getAISetupState: () => initial.promise, onAISetupState: fn => { listener = fn; return () => { listener = null; }; }, retryAISetup: () => handlers.retry(), clearLocalAIFiles: () => handlers.clear() };
  const exports = {};
  const compiled = ts.transpileModule(fs.readFileSync(path.join(__dirname, "../../src/settings/useAISetup.ts"), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  new Function("exports", "require", compiled)(exports, name => name === "react" ? react : { backend });
  const flush = () => {
    for (let n = 0; dirty || effects.length; n++) {
      assert.ok(n < 100);
      if (dirty) { dirty = false; index = 0; value = exports.useAISetup(); }
      effects.splice(0).forEach(effect => effect());
    }
    return value;
  };
  const dispose = () => slots.forEach(slot => slot.cleanup?.());
  flush(); t.after(dispose);
  return { initial, handlers, flush, dispose, emit: next => listener?.(next) };
}

test("Settings restores current progress and ignores late snapshots and retry responses", async t => {
  const f = fixture(t);
  f.emit({ revision: 4, status: "downloading", received_bytes: 450 });
  f.initial.resolve({ revision: 3, status: "checking", received_bytes: 0 }); await tick();
  assert.equal(f.flush().state.received_bytes, 450);
  const pending = deferred(); f.handlers.retry = () => pending.promise;
  const retry = f.flush().retry();
  f.emit({ revision: 6, status: "ready", received_bytes: 0 });
  pending.resolve({ revision: 5, status: "checking" }); await retry;
  assert.equal(f.flush().state.status, "ready");
});

test("Settings handles retry failures and unsubscribes without stopping the background setup", async t => {
  const f = fixture(t);
  f.initial.resolve({ revision: 1, status: "error", error: "Not enough disk space" }); await tick();
  f.handlers.retry = async () => { throw new Error("IPC unavailable"); };
  await f.flush().retry(); assert.match(f.flush().error, /Could not retry/);
  f.emit({ revision: 2, status: "ready" }); assert.equal(f.flush().error, null);
  f.dispose(); f.emit({ revision: 3, status: "disabled" });
  assert.equal(f.flush().state.status, "ready");
});

test("clear stays busy until cleanup finishes and ignores older IPC snapshots", async t => {
  const f = fixture(t);
  f.initial.resolve({ revision: 5, enabled: true, status: "ready" }); await tick();
  const pending = deferred(); f.handlers.clear = () => pending.promise;
  const clearing = f.flush().clearFiles();
  assert.equal(f.flush().clearing, true);
  f.emit({ revision: 6, enabled: false, status: "removing" });
  pending.resolve({ revision: 5, enabled: true, status: "ready" }); await clearing;
  assert.equal(f.flush().clearing, true);
  assert.equal(f.flush().state.enabled, false);
  f.emit({ revision: 7, enabled: false, status: "disabled" });
  assert.equal(f.flush().clearing, false);
});

test("a failed clear request unlocks the button and reports the failure", async t => {
  const f = fixture(t);
  f.initial.resolve({ revision: 1, enabled: true, status: "ready" }); await tick();
  f.handlers.clear = async () => { throw new Error("Could not persist preference"); };
  await f.flush().clearFiles();
  assert.equal(f.flush().clearing, false);
  assert.equal(f.flush().state.enabled, true);
  assert.match(f.flush().error, /Could not clear local AI files/);
});
