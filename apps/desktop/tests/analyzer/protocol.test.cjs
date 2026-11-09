const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { createInterface } = require("node:readline");
const repo = path.resolve(__dirname, "../../../..");

test("request enum accepts string commands, rejects invalid types, and keeps the worker usable", { timeout: 90000 }, async t => {
  for (const framework of ["net8.0", "net10.0"]) {
    await t.test(framework, async t => {
      const executable = path.join(repo, "packages/csharp-analyzer/bin/Debug", framework, process.platform === "win32" ? "CSharpAnalyzer.exe" : "CSharpAnalyzer");
      const child = spawn(executable, [], { stdio: ["pipe", "pipe", "pipe"] });
      const lines = createInterface({ input: child.stdout });
      let stderr = "", ready = false, complete = false;
      const errors = [];
      child.stderr.on("data", chunk => stderr += chunk);
      const timer = setTimeout(() => child.kill(), 60000);
      t.after(() => { clearTimeout(timer); lines.close(); if (child.exitCode === null) child.kill(); });
      const send = command => child.stdin.write(JSON.stringify({ version: 1, ...command }) + "\n");
      await new Promise((resolve, reject) => {
        child.on("error", reject);
        child.on("exit", code => {
          try {
            assert.equal(code, 0, stderr);
            assert.ok(ready); assert.ok(complete);
            assert.equal(errors.length, 4);
            assert.ok(errors.every(event => event.code === "invalid_request"));
            resolve();
          } catch (error) { reject(error); }
        });
        lines.on("line", line => {
          try {
            const event = JSON.parse(line);
            assert.equal(event.version, 1); assert.equal(typeof event.type, "string");
            assert.ok(!Object.hasOwn(event, "v"));
            if (event.type === "ready") {
              ready = true;
              for (const type of ["not-a-command", 1, "1", null]) send({ type });
              send({}); // Missing type defaults to Unknown, never Index.
              send({ version: 2, type: "index", request_id: "unsupported" });
              send({ type: "cancel", request_id: "not-running" });
              send({ type: "index", request_id: "valid", project_id: "test", root_path: path.join(repo, "examples/OrderSystem"), full_index: false, changed_paths: [], change_seq: 1 });
            } else if (event.type === "error") {
              assert.equal(event.request_id, undefined, event.message);
              errors.push(event);
            } else if (event.type === "index_complete") {
              assert.equal(event.request_id, "valid");
              assert.equal(event.nodes, 9); assert.equal(event.edges, 7);
              complete = true; send({ type: "shutdown" });
            }
          } catch (error) { reject(error); child.kill(); }
        });
      });
    });
  }
});
