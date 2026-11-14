const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { GraphService } = require("../../dist-electron/graphService.js");
const repo = path.resolve(__dirname, "../../../..");
const tick = () => new Promise(resolve => setTimeout(resolve, 25));
async function until(predicate) { for (let i = 0; i < 1200; i++) { if (await predicate()) return; await tick(); } throw new Error("Timed out waiting for index"); }
test("SQLite thread, cached reopening, background/inactive watching, safe source saves", { timeout: 90000 }, async t => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "codegraph-service-"));
  const root = path.join(temp, "OrderSystem");
  await fs.cp(path.join(repo, "examples/OrderSystem"), root, { recursive: true, filter: source => !/[\\/](bin|obj)([\\/]|$)/.test(source) });
  const override = process.env.CODEGRAPH_CSHARP_ANALYZER;
  process.env.CODEGRAPH_CSHARP_ANALYZER = path.join(repo, "packages/csharp-analyzer/bin/Debug/net10.0", process.platform === "win32" ? "CSharpAnalyzer.exe" : "CSharpAnalyzer");
  const service = new GraphService(); let disposed = false;
  t.after(async () => {
    if (!disposed) await service.dispose();
    if (override === undefined) delete process.env.CODEGRAPH_CSHARP_ANALYZER; else process.env.CODEGRAPH_CSHARP_ANALYZER = override;
    await fs.rm(temp, { recursive: true, force: true });
  });
  await service.init(path.join(temp, "data"), []);
  const clearCalls = [];
  const databaseGraph = service.database.graph.bind(service.database);
  service.database.graph = (method, ...args) => {
    if (method === "clearFocusCache") clearCalls.push(args[0]);
    return databaseGraph(method, ...args);
  };
  const statuses = []; service.onIndexStatus = status => statuses.push(status);
  const loaded = await service.openProject(root, () => undefined);
  assert.equal(loaded.status, "ready");
  const id = loaded.project_id;
  const classes = await service.classes(id);
  assert.equal(classes.reduce((count, cls) => count + cls.count, 0), 9);
  const method = (await service.symbols(id, "PrintFooter"))[0];
  const source = await service.methodSource(id, method.id);
  assert.ok(source.code.includes("PrintFooter"));
  assert.equal(source.editor_metadata.version, 1);
  assert.ok(source.editor_metadata.tokens.some(token => token.kind === "method"));
  const graph = await service.focus(id, method.id);
  assert.ok(Object.values(graph.methods).some(node => node.name === "Main"));
  const oldRevision = loaded.revision;
  service.setActiveProject(null); // Projects screen active: root must still index.
  const changedCode = source.code.replace("Console.WriteLine(", "Console.WriteLine(\"changed footer\" + ");
  const expandedCode = changedCode.replace("Console.WriteLine(", "// added line\n        Console.WriteLine(");
  const firstSave = await service.saveMethodSource(id, method.id, expandedCode, source.version);
  // Save again before Roslyn updates the original source span.
  await service.saveMethodSource(id, method.id, changedCode, firstSave.version);
  const savedFile = await fs.readFile(method.file_path, "utf8");
  assert.equal(savedFile.split("private void PrintFooter()").length, 2);
  assert.ok(!savedFile.includes("added line"));
  await until(() => statuses.some(status => status.revision && status.revision !== oldRevision));
  assert.ok((await service.searchMethods(id, "changed footer")).length > 0);
  await service.closeProject(id);
  assert.deepEqual(clearCalls, [id]);
  await assert.rejects(async () => service.focus(id, method.id), /Project is closed/);
  assert.equal((await service.listProjects()).length, 1);
  const reopened = await service.loadProject(id, () => undefined);
  assert.equal(reopened.status, "queued");
  assert.equal(reopened.revision, statuses.filter(status => status.revision).at(-1).revision);
  assert.ok((await service.focus(id, method.id)).methods[method.id]);
  const cachedRevision = reopened.revision;
  await until(() => statuses.some(status => status.revision && status.revision !== cachedRevision));
  const currentSource = await service.methodSource(id, method.id);
  const disk = await fs.readFile(method.file_path, "utf8");
  await fs.writeFile(method.file_path, disk + "\n// external edit\n");
  // A background read must not let an old editor overwrite a newer file.
  await service.methodSource(id, method.id);
  await assert.rejects(service.saveMethodSource(id, method.id, source.code, currentSource.version), /Source changed/);
  await service.deleteProject(id);
  assert.deepEqual(clearCalls, [id, id]);
  assert.equal((await service.listProjects()).length, 0);
  await service.dispose(); disposed = true;
});
