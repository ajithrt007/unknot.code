const { test } = require("node:test");
const assert = require("node:assert/strict");
const { IndexScheduler } = require("../../dist-electron/indexScheduler.js");
const { WorkerCrashError } = require("../../dist-electron/bridge.js");
const tick = () => new Promise(resolve => setTimeout(resolve, 10));
async function until(predicate) { for (let i = 0; i < 200; i++) { if (predicate()) return; await tick(); } throw new Error("Timed out"); }
function setup() {
  const calls = [], runs = [];
  const db = { async graph(method, ...args) { calls.push([method, ...args]); if (method === "state") return { revision: "{}" }; } };
  const worker = {
    index(request, event) { return new Promise((resolve, reject) => runs.push({ request, event, resolve, reject })); },
    cancel(id) { runs.find(run => run.request.request_id === id)?.reject(new Error("cancelled")); },
    async close() { for (const run of runs) run.reject(new Error("closed")); },
  };
  const scheduler = new IndexScheduler(db, worker);
  const complete = async run => {
    const base = { version: 1, project_id: run.request.project_id, request_id: run.request.request_id };
    await run.event({ ...base, type: "index_started", affected_scopes: ["a"], all_scopes: ["a"], watch_roots: [] });
    await run.event({ ...base, type: "index_complete", change_seq: run.request.change_seq, nodes: 0, edges: 0 });
    run.resolve();
  };
  return { scheduler, calls, runs, complete };
}
test("one running request, dirty union survives stale completion; inactive roots run", async t => {
  const { scheduler, calls, runs, complete } = setup(); t.after(() => scheduler.dispose());
  scheduler.open("a", "/a"); scheduler.open("b", "/b"); scheduler.setActive("a");
  scheduler.enqueue("a", "/a/one.cs", true, true); await until(() => runs.length === 1);
  scheduler.enqueue("a", "/a/two.cs", false, true);
  scheduler.enqueue("b", "/b/one.cs", true, true);
  assert.equal(runs.length, 1);
  await complete(runs[0]); await until(() => runs.length === 2);
  assert.equal(calls.filter(call => call[0] === "activate").length, 0);
  assert.deepEqual(runs[1].request.changed_paths.sort(), ["/a/one.cs", "/a/two.cs"]);
  const completed = scheduler.wait("a"); await complete(runs[1]); await completed;
  await until(() => runs.length === 3); assert.equal(runs[2].request.project_id, "b");
  await complete(runs[2]); await until(() => calls.filter(call => call[0] === "activate").length === 2);
});
test("close cancels work and does not activate late batches", async t => {
  const { scheduler, calls, runs } = setup(); t.after(() => scheduler.dispose());
  scheduler.open("a", "/a"); scheduler.enqueue("a", undefined, true, true); await until(() => runs.length === 1);
  await scheduler.close("a");
  assert.equal(calls.filter(call => call[0] === "activate").length, 0);
  assert.equal(scheduler.has("a"), false);
});
test("worker crashes retry once, then expose an error", async t => {
  const { scheduler, runs } = setup(); t.after(() => scheduler.dispose());
  scheduler.open("a", "/a"); const result = scheduler.wait("a");
  const failed = assert.rejects(result, /crash/);
  scheduler.enqueue("a", undefined, true, true); await until(() => runs.length === 1);
  runs[0].reject(new WorkerCrashError("crash")); await until(() => runs.length === 2);
  runs[1].reject(new WorkerCrashError("crash")); await failed;
  await tick(); assert.equal(runs.length, 2);
});

test("baseline yields to live indexing and restarts without activating project scopes", async t => {
  const { scheduler, calls, runs, complete } = setup(); t.after(() => scheduler.dispose());
  scheduler.open("a", "/a");
  const controller = new AbortController();
  const baseline = scheduler.baseline({ version: 1, type: "index", request_id: "baseline", project_id: "a", root_path: "/temporary", full_index: true, changed_paths: [], change_seq: 0 }, async () => {}, controller.signal);
  await until(() => runs.length === 1);
  scheduler.enqueue("a", "/a/change.cs", false, true);
  await until(() => runs.length === 2);
  assert.notEqual(runs[1].request.request_id, "baseline");
  await complete(runs[1]);
  await until(() => runs.length === 3);
  assert.equal(runs[2].request.request_id, "baseline");
  runs[2].resolve(); await baseline;
  assert.equal(calls.filter(call => call[0] === "activate").length, 1);
});
test("cancelled queued baselines never run; pausing blocks live work until resumed", async t => {
  const { scheduler, runs, complete } = setup(); t.after(() => scheduler.dispose());
  scheduler.open("a", "/a");
  await scheduler.pause(["a"]);
  scheduler.enqueue("a", undefined, true, true);
  await tick(); assert.equal(runs.length, 0);
  const controller = new AbortController();
  const baseline = scheduler.baseline({ version: 1, type: "index", request_id: "baseline", project_id: "a", root_path: "/temporary", full_index: true, changed_paths: [], change_seq: 0 }, async () => {}, controller.signal);
  const cancelled = assert.rejects(baseline, /cancelled/); controller.abort(); await cancelled;
  scheduler.resume(["a"]); await until(() => runs.length === 1);
  assert.notEqual(runs[0].request.request_id, "baseline"); await complete(runs[0]);
});

test("warnings follow only completed active revisions, deduplicate, and clear on a clean refresh", async t => {
  const { scheduler, runs, complete } = setup(); t.after(() => scheduler.dispose());
  const statuses = []; scheduler.onStatus = status => statuses.push(status);
  const warning = { type: "warning", code: "NU1903", message: "Package audit", file_path: "/a/Test.csproj" };
  scheduler.open("a", "/a");
  scheduler.enqueue("a", undefined, true, true); await until(() => runs.length === 1);
  await runs[0].event(warning); await runs[0].event(warning);
  assert.deepEqual(scheduler.warnings("a"), []);
  let done = scheduler.wait("a"); await complete(runs[0]); await done;
  const expected = [{ code: warning.code, message: warning.message, file_path: warning.file_path }];
  assert.deepEqual(scheduler.warnings("a"), expected);
  assert.deepEqual(statuses.find(status => status.revision).warnings, expected);

  scheduler.enqueue("a", undefined, true, true); await until(() => runs.length === 2);
  await runs[1].event({ ...warning, message: "Obsolete warning" });
  scheduler.enqueue("a", "/a/change.cs", false, true);
  await complete(runs[1]); await until(() => runs.length === 3);
  assert.deepEqual(scheduler.warnings("a"), expected);
  assert.equal(statuses.filter(status => status.revision).length, 1);
  await runs[2].event({ ...warning, message: "Failed attempt" });
  done = assert.rejects(scheduler.wait("a"), /missing dependency/);
  runs[2].reject(new Error("missing dependency")); await done;
  assert.deepEqual(scheduler.warnings("a"), expected);
  assert.equal(statuses.at(-1).status, "error");

  scheduler.enqueue("a", undefined, true, true); await until(() => runs.length === 4);
  done = scheduler.wait("a"); await complete(runs[3]); await done;
  assert.deepEqual(scheduler.warnings("a"), []);
  assert.deepEqual(statuses.at(-1).warnings, []);
  await scheduler.close("a"); assert.deepEqual(scheduler.warnings("a"), []);
});

test("warnings from a cancelled request cannot overwrite a paused project's completed warnings", async t => {
  const { scheduler, runs, complete } = setup(); t.after(() => scheduler.dispose());
  scheduler.open("a", "/a"); scheduler.enqueue("a", undefined, true, true);
  await until(() => runs.length === 1); let done = scheduler.wait("a"); await complete(runs[0]); await done;
  scheduler.enqueue("a", undefined, true, true); await until(() => runs.length === 2);
  await runs[1].event({ type: "warning", code: "NU1903", message: "Cancelled", file_path: "/a/Test.csproj" });
  await scheduler.pause(["a"]);
  assert.deepEqual(scheduler.warnings("a"), []);
  scheduler.resume(["a"]); await until(() => runs.length === 3);
  done = scheduler.wait("a"); await complete(runs[2]); await done;
  assert.deepEqual(scheduler.warnings("a"), []);
});
