const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { createInterface } = require("node:readline");
const fs = require("node:fs/promises");
const os = require("node:os");
const { worker, indexed } = require("../helpers/roslynWorker.cjs");
const repo = path.resolve(__dirname, "../../../..");

test("net11 worker indexes a net11 project", { timeout: 90000 }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "unknot-net11-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const project = path.join(root, "Fixture.csproj");
  await fs.writeFile(project, '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net11.0</TargetFramework><NuGetAudit>false</NuGetAudit></PropertyGroup></Project>');
  await fs.writeFile(path.join(root, "NuGet.Config"), '<configuration><packageSources><clear /></packageSources></configuration>');
  await fs.writeFile(path.join(root, "Code.cs"), 'public class Example { public void First() { Second(); } public void Second() {} }');
  const client = await worker(t, "net11.0");
  const graph = indexed(await client.index(project));
  assert.equal(graph.nodes.length, 2);
  assert.equal(graph.edges.length, 1);
});

test("UTF-8 protocol preserves Unicode project paths and identifiers", { timeout: 180000 }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "unknot-unicode-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const directory = path.join(root, "café 日本");
  await fs.mkdir(directory);
  const project = path.join(directory, "Fixture.csproj");
  await fs.writeFile(project, '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework><NuGetAudit>false</NuGetAudit></PropertyGroup></Project>');
  await fs.writeFile(path.join(directory, "NuGet.Config"), '<configuration><packageSources><clear /></packageSources></configuration>');
  await fs.writeFile(path.join(directory, "Code.cs"), "public class Café { public void Méthode() {} }");
  for (const framework of ["net8.0", "net10.0"]) await t.test(framework, async t => {
    const client = await worker(t, framework);
    const graph = indexed(await client.index(project));
    assert.equal(graph.nodes.length, 1);
    assert.equal(graph.nodes[0].name, "Méthode");
    assert.ok(graph.nodes[0].file_path.includes("café 日本"));
  });
});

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
