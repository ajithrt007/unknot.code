const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { spawn, execFileSync } = require("node:child_process");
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
test("OrderSystem streams nine nodes/seven edges; one process handles repeated requests", { timeout: 90000 }, async t => {
  const client = await worker(t);
  const root = path.join(repo, "examples/OrderSystem");
  const initial = indexed(await client.index(root));
  assert.equal(initial.nodes.length, 9); assert.equal(initial.edges.length, 7);
  assert.equal(new Set(initial.nodes.map(node => node.id)).size, 9);
  assert.ok(initial.nodes.every(node => typeof node.name === "string" && node.arguments.startsWith("(") && node.arguments.endsWith(")")));
  assert.deepEqual(initial.nodes.filter(node => node.name === "FindById").map(node => node.arguments).sort(), ["(int)", "(int, bool)"]);
  assert.equal(initial.nodes.find(node => node.name === "Main").arguments, "()");
  const second = indexed(await client.index(root, false, [path.join(root, "Program.cs")]));
  assert.equal(second.nodes.length, 9); assert.equal(second.edges.length, 7);
});
test("method metadata separates names from complex parameters and top-level entry points", { timeout: 90000 }, async t => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "unknotcode-method-metadata-"));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  await fs.writeFile(path.join(temp, "NuGet.Config"), '<configuration><packageSources><clear /></packageSources></configuration>');
  await fs.writeFile(path.join(temp, "Test.csproj"), '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework><OutputType>Exe</OutputType><Nullable>enable</Nullable></PropertyGroup></Project>');
  await fs.writeFile(path.join(temp, "Program.cs"), `using System.Collections.Generic;
_ = Service.Get(new List<(int, string)>(), null);
static class Service {
    public static string? Get(List<(int number, string text)> values, string? label) => label;
    public static int Get(int value) => value;
}`);
  const client = await worker(t);
  const { nodes } = indexed(await client.index(temp));
  assert.equal(nodes.length, 3);
  const methods = nodes.filter(node => node.name === "Get");
  assert.deepEqual(methods.map(node => node.arguments).sort(), ["(List<(int number, string text)>, string?)", "(int)"]);
  assert.equal(new Set(methods.map(node => node.id)).size, 2);
  const entry = nodes.find(node => node.kind === "entry_point");
  assert.equal(entry.name, "Main");
  assert.equal(entry.arguments, "(string[])");
  assert.equal(entry.signature, "Main(string[] args)");
  assert.ok(methods.some(method => method.signature.includes("values") && method.signature.includes("label")));
});
test("solution-wide references, first TFM, duplicate signatures, incremental dependent scopes", { timeout: 90000 }, async t => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "unknotcode-multi-"));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const root = path.join(temp, "root");
  await fs.cp(path.join(repo, "examples/MultiProject"), root, { recursive: true, filter: source => !/[\\/](bin|obj)([\\/]|$)/.test(source) });
  const client = await worker(t);
  const initial = indexed(await client.index(root));
  assert.equal(initial.nodes.length, 6);
  const duplicates = initial.nodes.filter(node => node.fully_qualified_name === "Same.Duplicate.Ping()");
  assert.equal(duplicates.length, 2); assert.notEqual(duplicates[0].id, duplicates[1].id);
  const run = initial.nodes.find(node => node.name === "Run"), get = initial.nodes.find(node => node.name === "Get");
  assert.ok(initial.edges.some(edge => edge.source === run.id && edge.target === get.id));
  assert.ok(run.editor_metadata.references.some(reference => reference.target_id === get.id));
  assert.ok(initial.nodes.every(node => !node.id.includes("net8.0")));
  const file = path.join(root, "B/Work.cs"), entry = path.join(root, "A/Entry.cs");
  await fs.writeFile(file, (await fs.readFile(file, "utf8")).replace("Get()", "Get(int value)"));
  await fs.writeFile(entry, (await fs.readFile(entry, "utf8")).replace(".Get()", ".Get(1)"));
  const incremental = indexed(await client.index(root, false, [file, entry]));
  assert.equal(incremental.start.affected_scopes.length, 2);
  assert.equal(incremental.start.all_scopes.length, 3);
  assert.ok(!incremental.nodes.some(node => node.id.includes("C/C.csproj")));
  const replacement = incremental.nodes.find(node => node.name === "Get");
  assert.notEqual(replacement.id, get.id);
  assert.ok(incremental.edges.some(edge => edge.source === run.id && edge.target === replacement.id));
  const solution = path.join(root, "OnlyAB.sln");
  const a = "{11111111-1111-1111-1111-111111111111}", b = "{22222222-2222-2222-2222-222222222222}";
  await fs.writeFile(solution, `Microsoft Visual Studio Solution File, Format Version 12.00
Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "A", "A/A.csproj", "${a}"
EndProject
Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "B", "B/B.csproj", "${b}"
EndProject
Global
  GlobalSection(SolutionConfigurationPlatforms) = preSolution
    Debug|Any CPU = Debug|Any CPU
  EndGlobalSection
  GlobalSection(ProjectConfigurationPlatforms) = postSolution
    ${a}.Debug|Any CPU.ActiveCfg = Debug|Any CPU
    ${b}.Debug|Any CPU.ActiveCfg = Debug|Any CPU
  EndGlobalSection
EndGlobal
`);
  const solutionIndex = indexed(await client.index(solution));
  assert.equal(solutionIndex.nodes.length, 5);
  assert.equal(solutionIndex.start.all_scopes.length, 2);
  const directoryIndex = indexed(await client.index(root));
  assert.equal(directoryIndex.nodes.length, 5); // Top-level solution wins over C.
});
function restoreReasons(events) {
  return events.filter(event => event.type === "progress" && event.stage === "restore"
    && event.detail.startsWith("Dependency loading failed;"));
}
test("clean full and incremental indexes restore once; prepared projects skip restore", { timeout: 90000 }, async t => {
  for (const framework of ["net8.0", "net10.0"]) {
    await t.test(framework, async t => {
      const temp = await fs.mkdtemp(path.join(os.tmpdir(), "unknotcode-restore-"));
      t.after(() => fs.rm(temp, { recursive: true, force: true }));
      await fs.writeFile(path.join(temp, "NuGet.Config"), '<configuration><packageSources><clear /></packageSources></configuration>');
      await fs.writeFile(path.join(temp, "Test.csproj"), `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>${framework}</TargetFramework></PropertyGroup></Project>`);
      const source = path.join(temp, "Test.cs");
      await fs.writeFile(source, 'public static class Test { public static int A() => B(); public static int B() => 1; }');
      const client = await worker(t, framework);
      const clean = await client.index(temp);
      assert.equal(indexed(clean).edges.length, 1);
      assert.equal(restoreReasons(clean).length, 1);
      assert.ok(clean.findIndex(e => e.type === "index_started") > clean.findIndex(e => e.stage === "restore"));
      for (const full of [true, false]) {
        const prepared = await client.index(temp, full, [source]);
        assert.equal(indexed(prepared).nodes.length, 2);
        assert.ok(!prepared.some(e => e.stage === "restore"));
      }
      await fs.rm(path.join(temp, "obj"), { recursive: true, force: true });
      const repaired = await client.index(temp, false, [source]);
      assert.equal(indexed(repaired).edges.length, 1);
      assert.equal(restoreReasons(repaired).length, 1);
      await fs.writeFile(path.join(temp, "Test.csproj"), '<Project Sdk="Microsoft.NET.Sdk">invalid XML');
      const invalid = await client.index(temp);
      assert.equal(invalid.at(-1).code, "index_failed");
      assert.ok(!invalid.some(e => e.stage === "restore" || e.type === "index_started" || e.type.endsWith("_batch")));
    });
  }
});
test("restore classification handles warnings and bounds persistent dependency failures", { timeout: 90000 }, async t => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "unknotcode-restore-codes-"));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  await fs.writeFile(path.join(temp, "NuGet.Config"), '<configuration><packageSources><clear /></packageSources></configuration>');
  const project = path.join(temp, "Test.csproj");
  const xml = '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup>';
  await fs.writeFile(project, xml + '</Project>');
  await fs.writeFile(path.join(temp, "Test.cs"), 'class Test { int A() => 1; }');
  const client = await worker(t);
  indexed(await client.index(temp));
  for (const code of ["NETSDK1004", "NETSDK1005", "NETSDK1047", "NETSDK1064", "NETSDK10040", "MSB3245"]) {
    await fs.writeFile(project, xml + `<Target Name="DependencyProbe" BeforeTargets="ResolveReferences"><Warning Code="${code}" Text="${code}: Dependency classification probe" /></Target></Project>`);
    const events = await client.index(temp);
    if (["NETSDK10040", "MSB3245"].includes(code)) {
      // MSBuild warnings may be surfaced as workspace failures; neither warrants restore.
      assert.equal(restoreReasons(events).length, 0);
    } else {
      assert.equal(events.at(-1).code, "index_failed", JSON.stringify(events));
      assert.match(events.at(-1).message, new RegExp(code));
      assert.equal(restoreReasons(events).length, 1);
      assert.equal(events.filter(e => e.stage === "load").length, 2);
      assert.ok(!events.some(e => e.type === "index_started" || e.type.endsWith("_batch")));
    }
  }
});
test("changed target and custom restore-assets path are respected", { timeout: 90000 }, async t => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "unknotcode-custom-assets-"));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  await fs.writeFile(path.join(temp, "NuGet.Config"), '<configuration><packageSources><clear /></packageSources></configuration>');
  await fs.writeFile(path.join(temp, "Directory.Build.props"), '<Project><PropertyGroup><BaseIntermediateOutputPath>custom-obj/</BaseIntermediateOutputPath></PropertyGroup></Project>');
  const project = path.join(temp, "Test.csproj");
  const xml = framework => `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>${framework}</TargetFramework></PropertyGroup></Project>`;
  await fs.writeFile(project, xml("net8.0"));
  await fs.writeFile(path.join(temp, "Test.cs"), 'class Test { int A() => 1; }');
  const client = await worker(t);
  indexed(await client.index(project));
  await fs.access(path.join(temp, "custom-obj/project.assets.json"));
  const prepared = await client.index(project);
  indexed(prepared);
  assert.equal(restoreReasons(prepared).length, 0);
  await fs.writeFile(project, xml("net10.0"));
  const changed = await client.index(project, false);
  indexed(changed);
  assert.equal(restoreReasons(changed).length, 1);
  await fs.writeFile(project, xml("net99.0"));
  const unsupported = await client.index(project);
  assert.equal(unsupported.at(-1).code, "index_failed");
  assert.equal(restoreReasons(unsupported).length, 0);
});
test("restore failure is bounded and publishes no partial graph", { timeout: 90000 }, async t => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "unknotcode-restore-fail-"));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  await fs.writeFile(path.join(temp, "NuGet.Config"), '<configuration><packageSources><clear /></packageSources></configuration>');
  await fs.writeFile(path.join(temp, "Test.csproj"), '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup><ItemGroup><PackageReference Include="UnKnotCode.Nonexistent.Package" Version="1.0.0" /></ItemGroup></Project>');
  const client = await worker(t);
  const events = await client.index(temp);
  assert.equal(events.at(-1).code, "index_failed");
  assert.match(events.at(-1).message, /dotnet restore failed/);
  assert.equal(restoreReasons(events).length, 1);
  assert.ok(!events.some(e => e.type === "index_started" || e.type.endsWith("_batch")));
  assert.equal(indexed(await client.index(path.join(repo, "examples/OrderSystem"))).nodes.length, 9);
});
test("restore failure includes the SDK diagnostic for an unsupported target", { timeout: 90000 }, async t => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "unknotcode-first-framework-"));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  await fs.writeFile(path.join(temp, "NuGet.Config"), '<configuration><packageSources><clear /></packageSources></configuration>');
  await fs.writeFile(path.join(temp, "Test.csproj"), '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFrameworks>net10.0;net99.0</TargetFrameworks></PropertyGroup></Project>');
  await fs.writeFile(path.join(temp, "Test.cs"), 'public class Test { public int A() => B(); public int B() => 1; }');
  const client = await worker(t);
  const events = await client.index(temp);
  assert.equal(events.at(-1).code, "index_failed");
  assert.match(events.at(-1).message, /NETSDK1045/);
  assert.match(events.at(-1).message, /net99\.0/);
  assert.ok(!events.some(event => event.type === "index_started" || event.type.endsWith("_batch")));
});
test("net8 worker runs framework-dependent on an installed SDK", { timeout: 90000 }, async t => {
  const client = await worker(t, "net8.0");
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "unknotcode-net8-"));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  await fs.writeFile(path.join(temp, "Test.csproj"), '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>');
  await fs.writeFile(path.join(temp, "Test.cs"), 'public static class Test { public static int A() => B(); public static int B() => 1; }');
  const graph = indexed(await client.index(temp));
  assert.equal(graph.nodes.length, 2); assert.equal(graph.edges.length, 1);
});
test("SDK 10 worker restores projects pinned to SDK 8/9 without leaking its MSBuild paths", { timeout: 90000 }, async t => {
  const installed = execFileSync("dotnet", ["--list-sdks"], { encoding: "utf8" });
  const majors = [8, 9].filter(major => new RegExp(`^${major}\\.`, "m").test(installed));
  if (!majors.length) { t.skip("Install SDK 8 or 9 to exercise mixed-SDK restores"); return; }
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "unknotcode-pinned-sdk-"));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const client = await worker(t);
  assert.match(client.ready.sdk, /^10\./);
  for (const major of majors) {
    await t.test(`global.json selects SDK ${major} while the same worker stays on SDK 10`, async () => {
      const root = path.join(temp, `sdk${major}`);
      await fs.mkdir(root);
      await fs.writeFile(path.join(root, "global.json"), JSON.stringify({ sdk: { version: `${major}.0.100`, rollForward: "latestFeature", allowPrerelease: false } }));
      await fs.writeFile(path.join(root, "Pinned.csproj"), `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net${major}.0</TargetFramework></PropertyGroup></Project>`);
      await fs.writeFile(path.join(root, "Pinned.cs"), "public static class Pinned { public static int A() => B(); public static int B() => 1; }");
      assert.match(execFileSync("dotnet", ["--version"], { cwd: root, encoding: "utf8" }), new RegExp(`^${major}\\.`));
      const full = indexed(await client.index(root));
      assert.equal(full.nodes.length, 2); assert.equal(full.edges.length, 1);
      const incremental = indexed(await client.index(root, false, [path.join(root, "Pinned.cs")]));
      assert.deepEqual(incremental.nodes.map(node => node.id).sort(), full.nodes.map(node => node.id).sort());
      assert.equal(incremental.edges.length, 1);
    });
  }
});
test("startup, DI implementations and MediatR dispatch connect across project scopes", { timeout: 90000 }, async t => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "unknotcode-dispatch-"));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  for (const name of ["Contracts", "Implementation", "Host"]) await fs.mkdir(path.join(temp, name));
  const properties = '<PropertyGroup><TargetFramework>net8.0</TargetFramework><ImplicitUsings>enable</ImplicitUsings><Nullable>enable</Nullable><NuGetAudit>false</NuGetAudit></PropertyGroup>';
  await fs.writeFile(path.join(temp, "Contracts/Contracts.csproj"), `<Project Sdk="Microsoft.NET.Sdk">${properties}<ItemGroup><PackageReference Include="MediatR" Version="12.1.1" /></ItemGroup></Project>`);
  await fs.writeFile(path.join(temp, "Implementation/Implementation.csproj"), `<Project Sdk="Microsoft.NET.Sdk">${properties}<ItemGroup><ProjectReference Include="../Contracts/Contracts.csproj" /></ItemGroup></Project>`);
  await fs.writeFile(path.join(temp, "Host/Host.csproj"), `<Project Sdk="Microsoft.NET.Sdk">${properties}<PropertyGroup><OutputType>Exe</OutputType></PropertyGroup><ItemGroup><FrameworkReference Include="Microsoft.AspNetCore.App" /><PackageReference Include="MediatR" Version="12.1.1" /><ProjectReference Include="../Contracts/Contracts.csproj" /><ProjectReference Include="../Implementation/Implementation.csproj" /></ItemGroup></Project>`);
  const contractFile = path.join(temp, "Contracts/Contracts.cs");
  const contracts = `using MediatR;
namespace Contracts;
public interface IWorker { int Work(); }
public interface ILoose { int Run(); }
public record Ping : IRequest<int>;
public record Fire : IRequest;
public class PingHandler : IRequestHandler<Ping, int> {
  private readonly IWorker worker;
  public PingHandler(IWorker worker) { this.worker = worker; }
  public Task<int> Handle(Ping request, CancellationToken cancellationToken) => Task.FromResult(worker.Work());
}
public class FireHandler : IRequestHandler<Fire> {
  public Task Handle(Fire request, CancellationToken cancellationToken) => Task.CompletedTask;
}
`;
  await fs.writeFile(contractFile, contracts);
  await fs.writeFile(path.join(temp, "Implementation/Workers.cs"), `using Contracts;
namespace Implementation;
public class Worker : IWorker { public int Work() => 1; }
public class OtherWorker : IWorker { int IWorker.Work() => 2; }
public class LooseOne : ILoose { public int Run() => 1; }
public class LooseTwo : ILoose { public int Run() => 2; }
`);
  const programFile = path.join(temp, "Host/Program.cs");
  const program = `using Contracts;
using Implementation;
using MediatR;
using Microsoft.Extensions.DependencyInjection;
Setup.Register(new ServiceCollection());
await Routes.Login(null!);
public static class Setup {
  public static void Register(IServiceCollection services) { services.AddScoped<IWorker, Worker>(); }
}
public static class Routes {
  public static Task<int> Login(ISender sender) => sender.Send(new Ping());
  public static Task Fire(ISender sender, CancellationToken token) => sender.Send(cancellationToken: token, request: new Fire());
  public static Task<int> Unknown(ISender sender, IRequest<int> request) => sender.Send(request);
}
`;
  await fs.writeFile(programFile, program);
  for (const framework of ["net8.0", "net10.0"]) {
    await t.test(framework, async () => {
      await fs.writeFile(programFile, program);
      await fs.writeFile(contractFile, contracts);
      const client = await worker(t, framework);
      const full = indexed(await client.index(temp));
      const find = (type, name) => full.nodes.find(n => n.containing_type === type && n.name === name);
      const entry = full.nodes.find(n => n.kind === "entry_point");
      assert.ok(entry); assert.match(entry.source_text, /Setup.Register/);
      assert.equal(entry.signature, "Main(string[] args)");
      assert.equal(entry.location.start_line, 5); assert.equal(entry.location.end_line, 6);
      const edge = (from, to, kind) => full.edges.some(e => e.source === from?.id && e.target === to?.id && e.kind === kind);
      assert.ok(edge(entry, find("Setup", "Register"), "calls"));
      assert.ok(edge(entry, find("Routes", "Login"), "calls"));
      const handler = find("Contracts.PingHandler", "Handle");
      assert.ok(edge(find("Routes", "Login"), handler, "dispatches"), client.stderr + JSON.stringify({ handler, edges: full.edges }));
      assert.ok(edge(find("Routes", "Fire"), find("Contracts.FireHandler", "Handle"), "dispatches"));
      assert.ok(!full.edges.some(e => e.source === find("Routes", "Unknown").id && e.kind === "dispatches"));
      const contract = find("Contracts.IWorker", "Work");
      assert.ok(edge(handler, contract, "calls"));
      assert.ok(edge(contract, find("Implementation.Worker", "Work"), "implements"));
      assert.ok(!full.edges.some(e => e.source === contract.id && e.target === full.nodes.find(n => n.containing_type === "Implementation.OtherWorker").id));
      assert.ok(edge(find("Contracts.ILoose", "Run"), find("Implementation.LooseOne", "Run"), "implements"));
      assert.ok(edge(find("Contracts.ILoose", "Run"), find("Implementation.LooseTwo", "Run"), "implements"));
      // Changing registrations must replace the contract's backwards dependency
      // too, although Contracts does not reference Host or Implementation.
      await fs.writeFile(programFile, program.replace("AddScoped<IWorker, Worker>", "AddScoped<IWorker, OtherWorker>"));
      const incremental = indexed(await client.index(temp, false, [programFile]));
      assert.equal(incremental.start.affected_scopes.length, 3);
      assert.ok(incremental.edges.some(e => e.source === contract.id && e.target === full.nodes.find(n => n.containing_type === "Implementation.OtherWorker").id && e.kind === "implements"));
      assert.ok(!incremental.edges.some(e => e.source === contract.id && e.target === find("Implementation.Worker", "Work").id));
      assert.equal(incremental.nodes.find(n => n.kind === "entry_point").id, entry.id);
      await fs.writeFile(contractFile, contracts.replace(/public class PingHandler[\s\S]*?(?=public class FireHandler)/, ""));
      const removed = indexed(await client.index(temp, false, [contractFile]));
      assert.ok(!removed.nodes.some(n => n.id === handler.id));
      assert.ok(!removed.edges.some(e => e.target === handler.id));
      assert.ok(removed.edges.every(e => removed.nodes.some(n => n.id === e.source) && removed.nodes.some(n => n.id === e.target)));
    });
  }
});
test("cancel interrupts work; subsequent requests remain usable; discovery prefers a nested solution", { timeout: 90000 }, async t => {
  const client = await worker(t);
  const cleanRoot = await fs.mkdtemp(path.join(os.tmpdir(), "unknotcode-cancel-restore-"));
  t.after(() => fs.rm(cleanRoot, { recursive: true, force: true }));
  await fs.cp(path.join(repo, "examples/OrderSystem"), cleanRoot, { recursive: true, filter: source => !/[\\/](bin|obj)([\\/]|$)/.test(source) });
  let cancelled = false;
  const events = await client.index(cleanRoot, true, [], event => {
    if (event.type === "progress" && event.stage === "restore" && !cancelled) { cancelled = true; client.send({ type: "cancel", request_id: event.request_id }); }
  });
  assert.equal(events.at(-1).code, "cancelled");
  assert.equal(indexed(await client.index(path.join(repo, "examples/OrderSystem"))).nodes.length, 9);
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "unknotcode-ambiguous-"));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  for (const dir of ["bin", "obj", "solutions"]) await fs.mkdir(path.join(temp, dir));
  for (const dir of ["bin", "obj"]) {
    await fs.writeFile(path.join(temp, dir, "Ignored.sln"), "invalid solution");
    await fs.writeFile(path.join(temp, dir, "Ignored.csproj"), "invalid project");
  }
  await fs.writeFile(path.join(temp, "Unused.csproj"), "invalid project");
  const projectPath = path.join(repo, "examples/OrderSystem/OrderSystem.csproj").replaceAll("\\", "/");
  const solution = `Microsoft Visual Studio Solution File, Format Version 12.00
Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "OrderSystem", "${projectPath}", "{11111111-1111-1111-1111-111111111111}"
EndProject
Global
EndGlobal
`;
  for (const name of ["One.sln", "Two.sln"]) await fs.writeFile(path.join(temp, "solutions", name), solution);
  assert.equal(indexed(await client.index(temp)).nodes.length, 9);
});

for (const framework of ["net8.0", "net10.0"]) {
  test(`semantic colors and exact source references (${framework})`, { timeout: 90000 }, async t => {
    const temp = await fs.mkdtemp(path.join(os.tmpdir(), "unknotcode-semantics-"));
    t.after(() => fs.rm(temp, { recursive: true, force: true }));
    await fs.writeFile(path.join(temp, "NuGet.Config"), '<configuration><packageSources><clear /></packageSources></configuration>');
    await fs.writeFile(path.join(temp, "Test.csproj"), `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>${framework}</TargetFramework><Nullable>enable</Nullable></PropertyGroup></Project>`);
    const file = `using System;
interface IService { void Send(int value); }
class Service : IService {
    public Service() { }
    public int Count { get; set; }
    private int count;
    public void Send(int value) { count = value; }
    public void Send(string value) { }
    public T Echo<T>(T value) => value;
    public void Run(IService service) {
        string text = "😀"; Send(text); Send(1);
        var result = Echo<int>(Count); result.Touch();
        Action<int> action = Send;
        service.Send(result);
        var created = new Service(); Service inferred = new();
        Run(service);
        void Local() { }
        Local(); Console.WriteLine(text);
        // Send(999) is a comment.
    }
}
static class Extensions { public static void Touch(this int value) { } }
`;
    await fs.writeFile(path.join(temp, "Source.cs"), file.replace(/\n/g, "\r\n"));
    const client = await worker(t, framework);
    const { nodes } = indexed(await client.index(temp));
    const run = nodes.find(node => node.name === "Run");
    const metadata = run.editor_metadata;
    assert.equal(metadata.version, 1);
    const lines = file.split("\n");
    const textAt = range => lines[range.start_line - 1].slice(range.start_column - 1, range.end_column - 1);
    assert.ok(!metadata.tokens.some(token => textAt(token) === "var"));
    const references = metadata.references.map(range => ({ text: textAt(range), target: nodes.find(node => node.id === range.target_id), range }));
    assert.ok(references.every(reference => reference.target));
    const sends = references.filter(reference => reference.text === "Send");
    assert.equal(sends.length, 4);
    assert.deepEqual(sends.map(reference => reference.target.arguments), ["(string)", "(int)", "(int)", "(int)"]);
    assert.equal(sends[3].target.containing_type, "IService");
    assert.equal(references.find(reference => reference.text === "Echo").target.name, "Echo");
    assert.equal(references.find(reference => reference.text === "Touch").target.containing_type, "Extensions");
    assert.equal(references.find(reference => reference.text === "Run").target.id, run.id);
    assert.deepEqual(references.filter(reference => ["Service", "new"].includes(reference.text)).map(reference => reference.target.name), [".ctor", ".ctor"]);
    assert.ok(!references.some(reference => ["Local", "WriteLine"].includes(reference.text)));
    assert.ok(!references.some(reference => lines[reference.range.start_line - 1].includes("//")));
    for (const [text, kind] of [["Run", "method"], ["IService", "interface"], ["service", "parameter"], ["text", "variable"], ["Count", "property"], ["Service", "class"]]) {
      assert.ok(metadata.tokens.some(token => textAt(token) === text && token.kind === kind), `${text}: ${kind}`);
    }
    const send = nodes.find(node => node.name === "Send" && node.containing_type === "Service" && node.arguments === "(int)");
    assert.ok(send.editor_metadata.tokens.some(token => textAt(token) === "count" && token.kind === "field"));
  });
}
