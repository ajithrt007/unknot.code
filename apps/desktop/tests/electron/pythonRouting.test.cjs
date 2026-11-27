const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { AnalyzerWorkers } = require("../../dist-electron/analyzers.js");
const python = process.env.UNKNOT_CODE_PYTHON || "python3";
const supported = spawnSync(python, ["-I", "-c", "import sys; sys.exit(sys.version_info < (3, 10))"]).status === 0;
test("mixed workers publish one combined revision only after both succeed", { skip: !supported && "Python 3.10 or newer is required" }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mixed-routing-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, "test.csproj"), "<Project />");
  await fs.writeFile(path.join(root, "test.py"), "def f():\n    return 1\n");
  const fake = { async index(r, emit) {
    const common = { version: 1, request_id: r.request_id, project_id: r.project_id };
    await emit({ ...common, type: "index_started", affected_scopes: ["csharp"], all_scopes: ["csharp"], watch_roots: [root] });
    await emit({ ...common, type: "node_batch", scope_key: "csharp", items: [] });
    await emit({ ...common, type: "index_complete", change_seq: r.change_seq, nodes: 0, edges: 0 });
  }, cancel() {}, async close() {} };
  const worker = new AnalyzerWorkers([], fake);
  t.after(() => worker.close());
  const request = { version: 1, type: "index", request_id: "r", project_id: "p", root_path: root, full_index: true, changed_paths: [], change_seq: 1 };
  const events = [];
  await worker.index(request, async event => events.push(event));
  const started = events.filter(e => e.type === "index_started");
  assert.equal(started.length, 1);
  assert.deepEqual(started[0].all_scopes.sort(), ["csharp", "python:."]);
  assert.equal(events.filter(e => e.type === "index_complete").length, 1);
  assert.ok(events.some(e => e.type === "node_batch" && e.scope_key === "python:."));
  await fs.writeFile(path.join(root, "test.py"), "def bad(:\n");
  const failed = [];
  await assert.rejects(worker.index({ ...request, request_id: "next" }, async event => failed.push(event)));
  assert.ok(!failed.some(e => ["index_started", "node_batch", "edge_batch", "index_complete"].includes(e.type)));
});
test("an invalid interpreter override reports a setup error before indexing", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "python-missing-"));
  await fs.writeFile(path.join(root, "main.py"), "def run():\n    pass\n");
  const previous = process.env.UNKNOT_CODE_PYTHON;
  process.env.UNKNOT_CODE_PYTHON = path.join(root, "missing-python");
  const worker = new AnalyzerWorkers([]);
  t.after(async () => {
    if (previous === undefined) delete process.env.UNKNOT_CODE_PYTHON; else process.env.UNKNOT_CODE_PYTHON = previous;
    await worker.close(); await fs.rm(root, { recursive: true, force: true });
  });
  await assert.rejects(worker.index({ version: 1, type: "index", request_id: "r", project_id: "p", root_path: root,
    full_index: true, changed_paths: [], change_seq: 1 }, async () => {}), /UNKNOT_CODE_PYTHON.*Python 3\.10/);
});
test("a project virtual environment is preferred when no override is set", { skip: !supported || process.platform === "win32" }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "python-venv-"));
  const bin = path.join(root, ".venv", "bin");
  await fs.mkdir(bin, { recursive: true });
  const executable = spawnSync(python, ["-I", "-c", "import sys; print(sys.executable)"], { encoding: "utf8" }).stdout.trim();
  await fs.symlink(executable, path.join(bin, "python"));
  await fs.writeFile(path.join(root, "main.py"), "def run():\n    pass\n");
  const previous = process.env.UNKNOT_CODE_PYTHON;
  delete process.env.UNKNOT_CODE_PYTHON;
  const worker = new AnalyzerWorkers([]);
  t.after(async () => {
    if (previous === undefined) delete process.env.UNKNOT_CODE_PYTHON; else process.env.UNKNOT_CODE_PYTHON = previous;
    await worker.close(); await fs.rm(root, { recursive: true, force: true });
  });
  const events = [];
  await worker.index({ version: 1, type: "index", request_id: "r", project_id: "p", root_path: root,
    full_index: true, changed_paths: [], change_seq: 1 }, async event => events.push(event));
  assert.ok(events.some(event => event.type === "node_batch" && event.items.some(node => node.name === "run")));
});
test("uv-managed Python is discovered offline when it is absent from PATH", { skip: !supported || process.platform === "win32" }, async t => {
  const { interpreter } = require("../../dist-electron/analyzers.js");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "python-uv-"));
  const bin = path.join(root, "bin"); await fs.mkdir(bin);
  const executable = spawnSync(python, ["-I", "-c", "import sys; print(sys.executable)"], { encoding: "utf8" }).stdout.trim();
  const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
  const argsFile = path.join(root, "uv-args");
  await fs.writeFile(path.join(bin, "uv"), `#!/bin/sh\nprintf '%s\\n' "$@" > ${quote(argsFile)}\nprintf '%s\\n' ${quote(executable)}\n`, { mode: 0o755 });
  const oldPath = process.env.PATH, oldOverride = process.env.UNKNOT_CODE_PYTHON;
  process.env.PATH = bin; delete process.env.UNKNOT_CODE_PYTHON;
  t.after(async () => {
    if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath;
    if (oldOverride === undefined) delete process.env.UNKNOT_CODE_PYTHON; else process.env.UNKNOT_CODE_PYTHON = oldOverride;
    await fs.rm(root, { recursive: true, force: true });
  });
  assert.equal(await interpreter(root), executable);
  const args = await fs.readFile(argsFile, "utf8");
  assert.match(args, /--offline/); assert.match(args, /--no-python-downloads/);
});
