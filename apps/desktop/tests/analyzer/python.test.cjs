const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const readline = require("node:readline");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const repo = path.resolve(__dirname, "../../../..");
const python = process.env.UNKNOT_CODE_PYTHON || "python3";
const supported = spawnSync(python, ["-I", "-c", "import sys; sys.exit(sys.version_info < (3, 10))"]).status === 0;
async function analyze(root) {
  const child = spawn(python, ["-I", "-u", path.join(repo, "packages/python-analyzer/worker.py")]);
  let stderr = ""; child.stderr.on("data", chunk => stderr += chunk);
  const events = [];
  try {
    for await (const line of readline.createInterface({ input: child.stdout })) {
      const event = JSON.parse(line); events.push(event);
      if (event.type === "ready") child.stdin.write(JSON.stringify({ version: 1, type: "index", request_id: "r", project_id: "p", root_path: root, full_index: true, changed_paths: [], change_seq: 1 }) + "\n");
      if (event.type === "index_complete" || event.type === "error") break;
    }
    assert.ok(events.length, stderr);
    return events;
  } finally { child.stdin.end(JSON.stringify({ type: "shutdown" }) + "\n"); }
}
test("Python worker indexes project-local calls, flow and stable source ranges", { skip: !supported && "Python 3.10 or newer is required" }, async () => {
  const root = path.join(repo, "examples/PythonOrderSystem");
  const events = await analyze(root);
  assert.equal(events.at(-1).type, "index_complete", JSON.stringify(events));
  const nodes = events.filter(e => e.type === "node_batch").flatMap(e => e.items);
  const edges = events.filter(e => e.type === "edge_batch").flatMap(e => e.items);
  const find = id => nodes.find(n => n.id === `python:${id}`);
  const dispatch = find("main.dispatch"), send = find("services.EmailService.send"), unknown = find("main.unknown");
  assert.ok(edges.some(e => e.source === dispatch.id && e.target === send.id && e.kind === "calls"));
  assert.ok(!edges.some(e => e.source === unknown.id));
  assert.ok(edges.some(e => e.kind === "implements" && e.source === send.id));
  assert.ok(nodes.some(n => n.kind === "entry_point"));
  assert.ok(find("main.outer.inner"));
  assert.equal(dispatch.execution_flow.status, "available");
  assert.ok(dispatch.execution_flow.edges.some(e => e.kind === "true"));
  assert.equal(dispatch.editor_metadata.references[0].target_id, send.id);
  const lines = (await fs.readFile(dispatch.file_path, "utf8")).split("\n");
  const span = lines.slice(dispatch.location.start_line - 1, dispatch.location.end_line);
  span[span.length - 1] = span.at(-1).slice(0, dispatch.location.end_column - 1);
  span[0] = span[0].slice(dispatch.location.start_column - 1);
  assert.equal(span.join("\n"), dispatch.source_text);
  const again = await analyze(root);
  assert.deepEqual(again.filter(e => e.type === "node_batch").flatMap(e => e.items.map(n => n.id)).sort(), nodes.map(n => n.id).sort());
});
test("Python syntax errors do not emit partial graphs", { skip: !supported && "Python 3.10 or newer is required" }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "python-graph-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, "broken.py"), "def broken(:\n");
  const events = await analyze(root);
  assert.equal(events.at(-1).type, "error");
  assert.ok(!events.some(e => e.type === "index_started" || e.type === "node_batch"));
});
test("Python references use UTF-16 columns and ignore calls before assignment", { skip: !supported && "Python 3.10 or newer is required" }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "python-columns-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, "example.py"), 'def target():\n    pass\n\ndef run():\n    text = "😀"; target()\n\ndef uncertain():\n    value.send()\n    value = Service()\n\nclass Service:\n    def send(self):\n        pass\n');
  const events = await analyze(root);
  const nodes = events.filter(e => e.type === "node_batch").flatMap(e => e.items);
  const run = nodes.find(n => n.name === "run");
  const ref = run.editor_metadata.references[0];
  const line = (await fs.readFile(path.join(root, "example.py"), "utf8")).split("\n")[ref.start_line - 1];
  assert.equal(line.slice(ref.start_column - 1, ref.end_column - 1), "target");
  const edges = events.filter(e => e.type === "edge_batch").flatMap(e => e.items);
  assert.ok(!edges.some(e => e.source === nodes.find(n => n.name === "uncertain").id));
});
