const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { GitDiffService } = require("../../dist-electron/gitDiffService.js");
const { git } = require("../../dist-electron/git.js");
const until = async predicate => {
  for (let i = 0; i < 800; i++) { const value = predicate(); if (value) return value; await new Promise(resolve => setTimeout(resolve, 10)); }
  throw new Error("Timed out");
};
async function setup(t) {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "unknot-warning-transport-")));
  await git(directory, ["init", "-b", "main"]);
  await git(directory, ["config", "user.name", "Test"]); await git(directory, ["config", "user.email", "test@example.com"]);
  await fs.writeFile(path.join(directory, "Test.csproj"), "first");
  await git(directory, ["add", "."]); await git(directory, ["commit", "-m", "baseline"]);
  await git(directory, ["switch", "-c", "other"]);
  await fs.writeFile(path.join(directory, "Test.csproj"), "second");
  await git(directory, ["commit", "-am", "other baseline"]); await git(directory, ["switch", "main"]);
  let revision = "r1";
  const calls = [], runs = [], statuses = [];
  const db = {
    async graph() { return { status: "ready", revision }; },
    async diff(method, ...args) {
      calls.push([method, ...args]);
      if (method === "compare") return { revision, comparison_id: args[3], graph: { methods: {}, edges: [] }, counts: { added: 0, modified: 0, removed: 0 } };
    },
  };
  const scheduler = { baseline(request, event, signal) {
    return new Promise((resolve, reject) => {
      const abort = () => reject(new Error("Comparison cancelled."));
      signal.addEventListener("abort", abort, { once: true });
      runs.push({ request, event, signal, reject, resolve() { signal.removeEventListener("abort", abort); resolve(); } });
    });
  } };
  const service = new GitDiffService(db, scheduler, { block() {} });
  service.onDiff = status => statuses.push(status);
  await service.open("project", path.join(directory, "Test.csproj"));
  t.after(async () => { await service.dispose(); await fs.rm(directory, { recursive: true, force: true }); });
  const warning = (run, message = "Package warning") => ({ type: "warning", code: "NU1903", message, file_path: run.request.root_path });
  return { directory, service, calls, runs, statuses, warning, revise(value) { revision = value; } };
}

test("baseline warnings survive cache reuse, deduplicate, and remap paths without leaking temporary exports", async t => {
  const { directory, service, calls, runs, statuses, warning, revise } = await setup(t);
  service.configure("project", { mode: "uncommitted" }); await until(() => runs.length === 1);
  const run = runs[0];
  await run.event(warning(run, "Interrupted attempt"));
  await run.event({ type: "progress", stage: "load" });
  await run.event(warning(run)); await run.event(warning(run)); run.resolve();
  let ready = await until(() => statuses.find(status => status.status === "ready"));
  const expected = [{ code: "NU1903", message: "Package warning", file_path: path.join(directory, "Test.csproj") }];
  assert.deepEqual(ready.result.warnings, expected);
  assert.deepEqual((await service.graph("project", ready.comparison_id)).warnings, expected);
  assert.equal(await fs.stat(path.dirname(run.request.root_path)).then(() => true, () => false), false);
  statuses.length = 0; revise("r2");
  service.indexed({ project_id: "project", status: "queued" });
  service.indexed({ project_id: "project", status: "ready", revision: "r2" });
  ready = await until(() => statuses.find(status => status.status === "ready"));
  assert.equal(runs.length, 1); assert.deepEqual(ready.result.warnings, expected);
  assert.equal(ready.result.revision, "r2");
  await service.close("project"); assert.equal(calls.at(-1)[0], "clear");
  await assert.rejects(service.graph("project", ready.comparison_id), /closed/);
});

test("cancelled comparisons cannot publish warnings and a clean replacement clears the previous baseline warnings", async t => {
  const { directory, service, runs, statuses, warning } = await setup(t);
  service.configure("project", { mode: "uncommitted" }); await until(() => runs.length === 1);
  await runs[0].event(warning(runs[0])); runs[0].resolve();
  await until(() => statuses.find(status => status.status === "ready")); statuses.length = 0;
  await git(directory, ["switch", "other"]);
  service.configure("project", { mode: "uncommitted" }); await until(() => runs.length === 2);
  await runs[1].event(warning(runs[1], "Cancelled warning"));
  service.configure("project", null);
  service.configure("project", { mode: "uncommitted" }); await until(() => runs.length === 3);
  await assert.rejects(runs[1].event(warning(runs[1], "Late warning")), /cancelled/);
  runs[2].resolve();
  const ready = await until(() => statuses.find(status => status.status === "ready"));
  assert.deepEqual(ready.result.warnings, []);
  assert.equal(statuses.filter(status => status.status === "ready").length, 1);
  assert.equal(await fs.stat(path.dirname(runs[1].request.root_path)).then(() => true, () => false), false);
  assert.equal(await fs.stat(path.dirname(runs[2].request.root_path)).then(() => true, () => false), false);
});


test("historical warnings outside the export fail instead of exposing temporary or external paths", async t => {
  const { service, runs, statuses, warning } = await setup(t);
  service.configure("project", { mode: "uncommitted" }); await until(() => runs.length === 1);
  const event = { ...warning(runs[0]), file_path: "/external/Unexpected.csproj" };
  const error = await runs[0].event(event).then(() => null, error => error);
  assert.match(error.message, /outside its repository/); runs[0].reject(error);
  const failed = await until(() => statuses.find(status => status.status === "error"));
  assert.match(failed.error, /outside its repository/);
  assert.equal(statuses.filter(status => status.status === "ready").length, 0);
  assert.equal(await fs.stat(path.dirname(runs[0].request.root_path)).then(() => true, () => false), false);
});
