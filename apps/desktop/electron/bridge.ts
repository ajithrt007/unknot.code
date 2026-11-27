// One framework-dependent analyzer process for the app; no per-project spawn.
import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { promisify } from "node:util";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { IndexEvent, IndexRequest } from "./workerProtocol";

const execute = promisify(execFile);
export class WorkerCrashError extends Error {}
export function currentRid(): string {
  const platforms: Record<string, string> = { darwin: "osx", win32: "win", linux: "linux" };
  if (!platforms[os.platform()] || !["arm64", "x64"].includes(os.arch())) throw new Error("Unsupported analyzer platform");
  return `${platforms[os.platform()]}-${os.arch()}`;
}
export function exeName(): string { return `CSharpAnalyzer${os.platform() === "win32" ? ".exe" : ""}`; }
function isFile(file: string): boolean { try { return fs.statSync(file).isFile(); } catch { return false; } }
export function locateHelper(resourceDirs: string[], framework: string): string {
  const candidates = [...new Set(resourceDirs)].map(dir => path.join(dir, "csharp-analyzer", framework, exeName()));
  candidates.push(path.resolve(__dirname, "../../../packages/csharp-analyzer/bin/Release", framework, currentRid(), "publish", exeName()));
  const helper = candidates.find(isFile);
  if (!helper) throw new Error(`Analyzer ${framework}/${currentRid()} is missing. Run ./scripts/build-csharp-analyzer.sh ${currentRid()} and ./scripts/collect-csharp-analyzer.sh ${currentRid()}.`);
  return helper;
}

export function frameworkForSdk(major: number): string | null {
  if (major >= 8 && major <= 9) return "net8.0";
  if (major === 10) return "net10.0";
  if (major === 11) return "net11.0";
  return null;
}

export function selectNet11Runtime(output: string): string | undefined {
  const versions = output.split(/\r?\n/).map(line => /^Microsoft\.NETCore\.App (11\.\d+\.\d+[^ ]*) \[/.exec(line)?.[1]).filter((version): version is string => !!version);
  const releases = versions.filter(version => !version.includes("-"));
  return releases[releases.length - 1] ?? versions[versions.length - 1];
}

async function installedSdk(): Promise<{ command: string; framework: string; root: string; version: string; runtimeVersion?: string }> {
  const commands = ["dotnet", "/usr/local/share/dotnet/dotnet", "/usr/share/dotnet/dotnet"].filter(Boolean) as string[];
  for (const command of commands) {
    try {
      const { stdout } = await execute(command, ["--list-sdks"], { timeout: 15000, windowsHide: true });
      const sdks = stdout.split(/\r?\n/).map(line => /^(\d+)\.(\d+)\.(\d+)[^ ]* \[(.+)\]$/.exec(line)).filter(Boolean) as RegExpExecArray[];
      sdks.sort((a, b) => Number(b[1]) - Number(a[1]) || Number(b[2]) - Number(a[2]) || Number(b[3]) - Number(a[3]));
      if (sdks[0] && Number(sdks[0][1]) >= 8) {
        const framework = frameworkForSdk(Number(sdks[0][1]));
        if (!framework) throw new Error(`.NET SDK ${sdks[0][1]} is not yet supported by this version of UnKnot Code. Update the app, or configure PATH to use a .NET installation with SDK 8–11.`);
        let runtimeVersion: string | undefined;
        if (framework === "net11.0") {
          const runtimes = await execute(command, ["--list-runtimes"], { timeout: 15000, windowsHide: true });
          runtimeVersion = selectNet11Runtime(runtimes.stdout);
          if (!runtimeVersion) throw new Error("The .NET 11 SDK was found, but its matching .NET 11 runtime was not found. Check the installation and architecture.");
        }
        return { command, framework, root: path.dirname(sdks[0][4]), version: sdks[0][0].split(" ")[0], runtimeVersion };
      }
    } catch (error) {
      if (error instanceof Error && (error.message.includes("is not yet supported") || error.message.includes("matching .NET 11 runtime"))) throw error;
      /* Try the standard installation locations for GUI launches. */
    }
  }
  throw new Error("Install the .NET SDK (8 or newer), not just the runtime. Then reopen the project. Check global.json if it requires a specific SDK.");
}

export class RoslynWorker {
  private child: ChildProcessWithoutNullStreams | null = null;
  private starting: Promise<void> | null = null;
  private active: { request: IndexRequest; event: (event: IndexEvent) => Promise<void>; resolve: () => void; reject: (error: Error) => void } | null = null;
  private stopping = false;
  constructor(private resourceDirs: string[], private findHelper = locateHelper) {}
  private async start(): Promise<void> {
    if (this.child) return;
    if (this.starting) return this.starting;
    this.starting = this.launch();
    try { await this.starting; } finally { this.starting = null; }
  }
  private async launch(): Promise<void> {
    const sdk = await installedSdk();
    const helper = this.findHelper(this.resourceDirs, sdk.framework);
    // Development protocol fixtures can be Node scripts on every platform.
    const nodeScript = /\.cjs$/i.test(helper);
    // --fx-version lets a net11 worker built with the released SDK run on an
    // installed 11.0 preview runtime, which precedes 11.0.0 in version order.
    const command = nodeScript ? process.execPath : sdk.runtimeVersion ? sdk.command : helper;
    const args = nodeScript ? [helper] : sdk.runtimeVersion ? ["exec", "--fx-version", sdk.runtimeVersion, path.join(path.dirname(helper), "CSharpAnalyzer.dll")] : [];
    const child = spawn(command, args, { windowsHide: true, env: { ...process.env,
      ...(nodeScript ? { ELECTRON_RUN_AS_NODE: "1" } : {}), DOTNET_ROOT: sdk.root, DOTNET_ROLL_FORWARD_TO_PRERELEASE: "1",
      PATH: `${sdk.root}${path.delimiter}${process.env.PATH ?? ""}` } });
    let stderr = "";
    child.stderr.on("data", chunk => { stderr = (stderr + chunk).slice(-8000); });
    await new Promise<void>((resolve, reject) => {
      let ready = false;
      const timeout = setTimeout(() => { reject(new Error("Analyzer startup timed out")); child.kill(); }, 30000);
      const failed = (error: Error) => {
        clearTimeout(timeout);
        const ownsActive = this.child === child;
        if (ownsActive) this.child = null;
        reject(error);
        if (ownsActive) { this.active?.reject(error); this.active = null; }
      };
      child.on("error", failed);
      child.on("exit", (code, signal) => failed(new WorkerCrashError(`Analyzer exited (${code ?? signal}). ${stderr}`)));
      child.stdin.on("error", failed);
      void (async () => {
        let buffer = "";
        child.stdout.setEncoding("utf8");
        for await (const chunk of child.stdout) {
          buffer += chunk;
          let newline: number;
          while ((newline = buffer.indexOf("\n")) >= 0) {
            const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
            if (Buffer.byteLength(line) > 2 * 1024 * 1024) throw new Error("Analyzer frame exceeds 2 MiB");
            const event = JSON.parse(line) as IndexEvent;
            if (event.version !== 1) throw new Error("Unsupported analyzer protocol");
            if (!ready) {
              if (event.type === "error") throw new Error(`${event.message} Detected SDK: ${sdk.version}; analyzer: ${sdk.framework}; .NET root: ${sdk.root}.`);
              if (event.type !== "ready") throw new Error("Analyzer did not send ready");
              ready = true; this.child = child; clearTimeout(timeout); resolve(); continue;
            }
            if (!["index_started", "node_batch", "edge_batch", "progress", "warning", "index_complete", "error"].includes(event.type)) throw new Error("Unexpected analyzer event");
            if (event.type === "error" && !event.request_id) throw new Error(event.message);
            const active = this.active;
            if (!active || !("request_id" in event) || event.request_id !== active.request.request_id) continue;
            if (event.project_id !== active.request.project_id) throw new Error("Analyzer project mismatch");
            await active.event(event); // Await DB acknowledgement: stdout backpressure.
            if (event.type === "index_complete" || event.type === "error") {
              this.active = null;
              if (event.type === "error") active.reject(new Error(event.message)); else active.resolve();
            }
          }
          if (Buffer.byteLength(buffer) > 2 * 1024 * 1024) throw new Error("Analyzer frame exceeds 2 MiB");
        }
      })().catch(error => { failed(error); child.kill(); });
    });
  }
  async index(request: IndexRequest, event: (event: IndexEvent) => Promise<void>): Promise<void> {
    if (this.stopping) throw new Error("Analyzer is shutting down");
    await this.start();
    if (this.active) throw new Error("Analyzer scheduler attempted parallel requests");
    return new Promise((resolve, reject) => {
      this.active = { request, event, resolve, reject };
      this.send(request);
    });
  }
  private send(command: unknown): void { this.child?.stdin.write(JSON.stringify(command) + "\n"); }
  cancel(requestId: string): void { this.send({ version: 1, type: "cancel", request_id: requestId }); }
  async close(): Promise<void> {
    this.stopping = true;
    if (this.starting) await this.starting.catch(() => undefined);
    const child = this.child;
    if (!child) return;
    await new Promise<void>(resolve => {
      const timer = setTimeout(() => child.kill(), 5000);
      child.once("exit", () => { clearTimeout(timer); resolve(); });
      this.send({ version: 1, type: "shutdown" });
      child.stdin.end();
    });
  }
}
