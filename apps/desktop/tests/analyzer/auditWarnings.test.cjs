const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { promisify } = require("node:util");
const execute = promisify(require("node:child_process").execFile);
const { worker, indexed } = require("../helpers/roslynWorker.cjs");

async function fixture(t, framework) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "unknot-audit-tests-")));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const library = path.join(root, "Package"), app = path.join(root, "App"), feed = path.join(root, "feed"), packages = path.join(root, "packages");
  await fs.mkdir(library); await fs.mkdir(app); await fs.mkdir(feed);
  await fs.writeFile(path.join(root, "NuGet.Config"), `<configuration><packageSources><clear /><add key="local" value="${feed}" /></packageSources></configuration>`);
  await fs.writeFile(path.join(library, "Audit.LocalDependency.csproj"), '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework><PackageId>Audit.LocalDependency</PackageId><Version>1.0.0</Version></PropertyGroup></Project>');
  await fs.writeFile(path.join(library, "External.cs"), 'namespace AuditPackage; public sealed class External { public int Value => 1; }');
  await execute("dotnet", ["pack", library, "-o", feed, "--disable-build-servers", "-p:UseSharedCompilation=false", "-v", "quiet"], { timeout: 45000 });
  const project = path.join(app, "App.csproj"), source = path.join(app, "Flow.cs"), assets = path.join(app, "obj/project.assets.json");
  const xml = (properties = "", targets = "", tfms) => `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup>${tfms ? `<TargetFrameworks>${tfms}</TargetFrameworks>` : `<TargetFramework>${framework}</TargetFramework>`}<RestorePackagesPath>${packages}</RestorePackagesPath><RestoreFallbackFolders>${process.env.NUGET_PACKAGES || path.join(os.homedir(), ".nuget/packages")}</RestoreFallbackFolders>${properties}</PropertyGroup><ItemGroup><PackageReference Include="Audit.LocalDependency" Version="1.0.0" /></ItemGroup>${targets}</Project>`;
  const code = 'using AuditPackage; public class Flow { public int Root(External value) => Leaf(value); public int Leaf(External value) => value.Value; }';
  await fs.writeFile(project, xml()); await fs.writeFile(source, code);
  const client = await worker(t, framework);
  indexed(await client.index(project));
  const logs = ["NU1901", "NU1902", "NU1903", "NU1904"].map((code, i) => ({ code, level: "Warning", message: `Audit message ${i}: dépendance — https://example.invalid/advisory/${i}`, targetGraphs: [framework] }));
  async function writeLogs(values = logs) {
    const json = JSON.parse(await fs.readFile(assets, "utf8")); json.logs = values;
    await fs.writeFile(assets, JSON.stringify(json));
  }
  async function reset(properties = "", targets = "") {
    await fs.writeFile(project, xml(properties, targets)); await fs.writeFile(source, code); await writeLogs();
  }
  function success(events, count = 4) {
    const result = indexed(events);
    assert.equal(result.nodes.length, 2); assert.equal(result.edges.length, 1);
    assert.ok(result.nodes.every(n => n.arguments === "(External)"), "package type symbols remain resolved");
    assert.equal(events.filter(e => e.type === "warning").length, count);
    assert.equal(events.filter(e => e.stage === "restore").length, 0);
    return result;
  }
  function failure(events, pattern) {
    assert.equal(events.at(-1).type, "error", JSON.stringify(events.at(-1)));
    assert.match(events.at(-1).message, pattern);
    assert.ok(!events.some(e => e.type === "index_started" || e.type.endsWith("_batch")), "failure publishes no partial graph");
  }
  return { root, app, project, source, assets, packages, xml, code, client, logs, writeLogs, reset, success, failure };
}

test("audit warning classification preserves resolved graphs and fails closed on dependency errors", { timeout: 180000 }, async t => {
  for (const framework of ["net8.0", "net10.0"]) await t.test(framework, async t => {
    const f = await fixture(t, framework);
    await t.test("all four audit codes remain visible, duplicate records deduplicate, incremental analysis reuses restore", async () => {
      await f.writeLogs([...f.logs, ...f.logs]);
      const events = await f.client.index(f.project); f.success(events);
      assert.deepEqual(events.filter(e => e.type === "warning").map(e => e.code), ["NU1901", "NU1902", "NU1903", "NU1904"]);
      assert.ok(events.filter(e => e.type === "warning").every(e => e.file_path === f.project));
      f.success(await f.client.index(f.project, false, [f.source]));
    });
    await t.test("ordinary source errors do not become dependency failures", async () => {
      await f.reset(); await fs.writeFile(f.source, f.code.replace("value.Value", "MissingName"));
      f.success(await f.client.index(f.project));
    });
    await t.test("an audit-like warning without a matching restore record remains fatal", async () => {
      await f.reset("", '<Target Name="Probe" BeforeTargets="ResolveReferences"><Warning Code="NU1903" Text="Unrecognized warning" /></Target>');
      f.failure(await f.client.index(f.project), /Unrecognized warning/);
    });
    await t.test("mixed genuine MSBuild error is never hidden by audit warnings", async () => {
      await f.reset("", '<Target Name="Probe" BeforeTargets="ResolveReferences"><Error Code="MSB4999" Text="Genuine project failure" /></Target>');
      f.failure(await f.client.index(f.project), /Genuine project failure/);
    });
    await t.test("NuGet errors and elevated audit errors remain fatal", async () => {
      await f.reset(); await f.writeLogs([...f.logs, { code: "NU1101", level: "Error", message: "Package not found" }]);
      f.failure(await f.client.index(f.project), /NU1101/);
      await f.reset(); await f.writeLogs([{ ...f.logs[2], level: "Error" }]);
      f.failure(await f.client.index(f.project), /NU1903/);
    });
    await t.test("TreatWarningsAsErrors and per-code elevation are respected", async () => {
      for (const properties of ['<TreatWarningsAsErrors>true</TreatWarningsAsErrors>', '<WarningsAsErrors>NU1903</WarningsAsErrors>']) {
        await f.reset(properties); f.failure(await f.client.index(f.project), /Audit message/);
      }
    });
    await t.test("explicit WarningsNotAsErrors allows audited projects to load", async () => {
      await f.reset('<TreatWarningsAsErrors>true</TreatWarningsAsErrors><WarningsNotAsErrors>NU1901;NU1902;NU1903;NU1904</WarningsNotAsErrors>');
      f.success(await f.client.index(f.project));
    });
    await t.test("invalid metadata with an existing package folder is rejected", async () => {
      await f.reset();
      const dll = path.join(f.packages, "audit.localdependency/1.0.0/lib/net8.0/Audit.LocalDependency.dll");
      const original = await fs.readFile(dll);
      try { await fs.writeFile(dll, "invalid managed assembly"); f.failure(await f.client.index(f.project), /Metadata reference|metadata|PE image|Assembly/i); }
      finally { await fs.writeFile(dll, original); }
    });
    await t.test("native PE files in a package compile group do not block indexing", async () => {
      await f.reset();
      const asset = "lib/net8.0/native.dll";
      const dll = path.join(f.packages, "audit.localdependency/1.0.0", asset);
      // Minimal native PE32 image with no CLR metadata directory.
      const pe = Buffer.alloc(512);
      pe.write("MZ", 0); pe.writeUInt32LE(128, 60); pe.write("PE\0\0", 128);
      pe.writeUInt16LE(0x14c, 132); pe.writeUInt16LE(224, 148);
      pe.writeUInt16LE(0x2102, 150); pe.writeUInt16LE(0x10b, 152);
      pe.writeUInt32LE(16, 244);
      await fs.writeFile(dll, pe);
      const assets = JSON.parse(await fs.readFile(f.assets, "utf8"));
      const target = assets.targets[framework];
      target["Audit.LocalDependency/1.0.0"].compile[asset] = {};
      await fs.writeFile(f.assets, JSON.stringify(assets));
      try { f.success(await f.client.index(f.project)); }
      finally {
        delete target["Audit.LocalDependency/1.0.0"].compile[asset];
        await fs.writeFile(f.assets, JSON.stringify(assets));
        await fs.rm(dll, { force: true });
      }
    });
    await t.test("missing compilation asset does not produce a partial semantic graph", async () => {
      await f.reset();
      const dll = path.join(f.packages, "audit.localdependency/1.0.0/lib/net8.0/Audit.LocalDependency.dll");
      const original = await fs.readFile(dll);
      try { await fs.rm(dll); f.failure(await f.client.index(f.project), /NETSDK1064|Compilation asset/); }
      finally { await fs.writeFile(dll, original); }
    });
    await t.test("non-audit warning codes and ordinary errors cannot borrow another audit's exemption", async () => {
      await f.reset(); await f.writeLogs([{ code: "NU1605", level: "Warning", message: "Dependency downgrade" }]);
      f.failure(await f.client.index(f.project), /Dependency downgrade/);
      await f.reset("", '<Target Name="Probe" BeforeTargets="ResolveReferences"><Error Code="NU1903" Text="An audit code used by an actual error" /></Target>');
      f.failure(await f.client.index(f.project), /actual error/);
    });
    await t.test("clearing warnings clears the completed warning set", async () => {
      await f.reset(); await f.writeLogs([]); f.success(await f.client.index(f.project), 0);
    });
  });
});

test("multi-target project reports each audit once and keeps first-framework semantics", { timeout: 90000 }, async t => {
  const f = await fixture(t, "net10.0");
  await fs.writeFile(f.project, f.xml("", "", "net8.0;net10.0"));
  indexed(await f.client.index(f.project)); await f.writeLogs([...f.logs, ...f.logs]);
  const events = await f.client.index(f.project); const graph = f.success(events);
  assert.ok(graph.nodes.every(n => n.id.includes("net8.0")));
});

// Both framework cases build and index several projects sequentially; allow for slow CI runners.
test("audited project references retain semantic caller edges and identify each warning's project", { timeout: 240000 }, async t => {
  for (const framework of ["net8.0", "net10.0"]) await t.test(framework, async t => {
    const f = await fixture(t, framework);
    const consumer = path.join(f.root, "Consumer"); await fs.mkdir(consumer);
    const project = path.join(consumer, "Consumer.csproj");
    await fs.writeFile(project, `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>${framework}</TargetFramework><RestorePackagesPath>${f.packages}</RestorePackagesPath><RestoreFallbackFolders>${process.env.NUGET_PACKAGES || path.join(os.homedir(), ".nuget/packages")}</RestoreFallbackFolders></PropertyGroup><ItemGroup><ProjectReference Include="../App/App.csproj" /><PackageReference Include="Audit.LocalDependency" Version="1.0.0" /></ItemGroup></Project>`);
    await fs.writeFile(path.join(consumer, "Caller.cs"), 'public class Consumer { public int Caller(AuditPackage.External value) => new Flow().Root(value); }');
    indexed(await f.client.index(project));
    await execute("dotnet", ["build", project, "--no-restore", "--disable-build-servers", "-p:UseSharedCompilation=false", "-v", "minimal"], { timeout: 45000 });
    await f.writeLogs();
    const assetsFile = path.join(consumer, "obj/project.assets.json");
    const assets = JSON.parse(await fs.readFile(assetsFile, "utf8")); assets.logs = f.logs;
    await fs.writeFile(assetsFile, JSON.stringify(assets));
    const events = await f.client.index(project); const graph = indexed(events);
    assert.equal(graph.nodes.length, 3); assert.equal(graph.edges.length, 2, JSON.stringify({ nodes: graph.nodes.map(n => ({ name: n.name, arguments: n.arguments, id: n.id })), edges: graph.edges }));
    const caller = graph.nodes.find(n => n.name === "Caller"), root = graph.nodes.find(n => n.name === "Root");
    assert.ok(graph.edges.some(e => e.source === caller.id && e.target === root.id));
    const warnings = events.filter(e => e.type === "warning"); assert.equal(warnings.length, 8);
    assert.deepEqual([...new Set(warnings.map(w => w.file_path))].sort(), [f.project, project].sort());
    await f.reset("", '<Target Name="Probe" BeforeTargets="ResolveReferences"><Error Text="Referenced project cannot load" /></Target>');
    f.failure(await f.client.index(project), /Referenced project cannot load/);
  });
});
