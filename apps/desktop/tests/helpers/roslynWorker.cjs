const assert = require("node:assert/strict");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { createInterface } = require("node:readline");
const repo = path.resolve(__dirname, "../../../..");
const binary = framework => path.join(repo, "packages/csharp-analyzer/bin/Debug", framework, process.platform === "win32" ? "CSharpAnalyzer.exe" : "CSharpAnalyzer");
async function worker(t, framework = "net10.0") {
  const child = spawn(binary(framework), [], { stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "", active;
  child.stderr.on("data", chunk => stderr += chunk);
  let readyResolve, readyReject;
  const ready = new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
  const lines = createInterface({ input: child.stdout });
  lines.on("line", line => {
    const event = JSON.parse(line);
    assert.equal(event.version, 1);
    assert.ok(Buffer.byteLength(line) <= 2 * 1024 * 1024);
    if (event.type === "ready") { readyResolve(event); return; }
    if (event.type === "error" && !event.request_id) { readyReject(new Error(event.message)); return; }
    if (!active || active.request_id !== event.request_id) return;
    active.events.push(event); active.onEvent?.(event);
    if (["index_complete", "error"].includes(event.type)) { const current = active; active = null; current.resolve(current.events); }
  });
  child.on("error", error => { readyReject(error); active?.reject(error); });
  child.on("exit", code => { readyReject(new Error(`Worker exited ${code}: ${stderr}`)); active?.reject(new Error(stderr)); });
  const send = command => child.stdin.write(JSON.stringify({ version: 1, ...command }) + "\n");
  t.after(async () => {
    if (child.exitCode !== null) return;
    await new Promise(resolve => { const timer = setTimeout(() => child.kill(), 5000); child.once("exit", () => { clearTimeout(timer); resolve(); }); send({ type: "shutdown" }); });
    lines.close();
  });
  const readyEvent = await ready;
  let seq = 0;
  return {
    pid: child.pid, send, ready: readyEvent, get stderr() { return stderr; },
    index(root_path, full = true, changed_paths = [], onEvent) {
      return new Promise((resolve, reject) => {
        const request_id = `request-${++seq}`;
        active = { request_id, events: [], resolve, reject, onEvent };
        send({ type: "index", request_id, project_id: "test", root_path, full_index: full, changed_paths, change_seq: seq });
      });
    },
  };
}
function indexed(events) {
  const error = events.find(event => event.type === "error");
  assert.equal(error, undefined, error?.message);
  assert.equal(events.at(-1).type, "index_complete");
  return { nodes: events.filter(event => event.type === "node_batch").flatMap(event => event.items), edges: events.filter(event => event.type === "edge_batch").flatMap(event => event.items), start: events.find(event => event.type === "index_started") };
}
module.exports = { worker, indexed };
