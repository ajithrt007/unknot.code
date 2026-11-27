import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { RoslynWorker, WorkerCrashError } from "./bridge";
import type { IndexEvent, IndexRequest } from "./workerProtocol";

const exec = promisify(execFile);
const ignored = new Set([".git", ".venv", "venv", "env", "node_modules", "__pycache__", "build", "dist", ".tox", ".mypy_cache", ".pytest_cache", "site-packages", "bin", "obj"]);

export async function languages(input: string): Promise<{ python: boolean; csharp: boolean }> {
  const stat = await fs.stat(input);
  if (!stat.isDirectory()) return { python: input.toLowerCase().endsWith(".py"), csharp: /\.(sln|csproj)$/i.test(input) };
  const found = { python: false, csharp: false };
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      if (entry.isDirectory() && !ignored.has(entry.name) && !entry.name.endsWith(".egg-info")) await walk(path.join(dir, entry.name));
      else if (entry.isFile()) {
        if (entry.name.endsWith(".py")) found.python = true;
        if (/\.(sln|csproj)$/i.test(entry.name)) found.csharp = true;
      }
      if (found.python && found.csharp) return;
    }
  };
  await walk(input);
  return found;
}

export async function interpreter(root: string): Promise<string> {
  const stat = await fs.stat(root);
  const base = stat.isDirectory() ? root : path.dirname(root);
  const override = process.env.UNKNOT_CODE_PYTHON;
  const virtual = [".venv", "venv"].map(dir => path.join(base, dir, process.platform === "win32" ? "Scripts/python.exe" : "bin/python"));
  const candidates = override ? [override] : [...virtual, ...(process.platform === "win32" ? ["python", "py"] : ["python3", "python3.14", "python3.13", "python3.12", "python3.11", "python3.10", "python"])];
  const usable = async (candidate: string): Promise<boolean> => {
    try {
      const { stdout } = await exec(candidate, ["-I", "-c", "import sys; print('%d.%d' % sys.version_info[:2])"], { timeout: 10000, windowsHide: true });
      const match = /^(\d+)\.(\d+)/.exec(stdout.trim());
      return !!match && (Number(match[1]) > 3 || Number(match[1]) === 3 && Number(match[2]) >= 10);
    } catch { return false; }
  };
  for (const candidate of candidates) if (await usable(candidate)) return candidate;
  if (!override) {
    // uv can manage interpreters outside PATH. Never install or contact the network.
    const uvCommands = ["uv", path.join(os.homedir(), ".local", "bin", process.platform === "win32" ? "uv.exe" : "uv")];
    for (const uv of uvCommands) {
      try {
        const { stdout } = await exec(uv, ["python", "find", "--no-cache", "--no-project", "--no-config", "--no-python-downloads", "--offline", ">=3.10"], { timeout: 10000, windowsHide: true });
        const candidate = stdout.trim();
        if (candidate && await usable(candidate)) return candidate;
      } catch { /* uv is optional. */ }
    }
  }
  throw new Error(override ? `UNKNOT_CODE_PYTHON must point to Python 3.10 or newer: ${override}` : "Python 3.10 or newer was not found. Check your Python installation or set UNKNOT_CODE_PYTHON to its executable.");
}

export class AnalyzerWorkers {
  private csharp: Pick<RoslynWorker, "index" | "cancel" | "close">;
  private child: ChildProcessWithoutNullStreams | null = null;
  private cancelled = new Set<string>();
  private stopping = false;
  constructor(private resourceDirs: string[], csharp?: Pick<RoslynWorker, "index" | "cancel" | "close">) { this.csharp = csharp ?? new RoslynWorker(resourceDirs); }
  async index(request: IndexRequest, event: (event: IndexEvent) => Promise<void>): Promise<void> {
    const found = await languages(request.root_path);
    const starts: Extract<IndexEvent, { type: "index_started" }>[] = [];
    const batches: IndexEvent[] = [];
    let nodes = 0, edges = 0;
    const gather = async (item: IndexEvent) => {
      if (item.type === "index_started") starts.push(item);
      else if (item.type === "node_batch" || item.type === "edge_batch") batches.push(item);
      else if (item.type === "index_complete") { nodes += item.nodes; edges += item.edges; }
      else await event(item);
    };
    const check = () => { if (this.stopping || this.cancelled.has(request.request_id)) throw new Error("Analysis cancelled."); };
    try {
      check();
      if (found.csharp) await this.csharp.index(request, gather);
      check();
      if (found.python) await this.python(request, gather);
      check();
      await event({ version: 1, type: "index_started", request_id: request.request_id, project_id: request.project_id,
        affected_scopes: starts.flatMap(item => item.affected_scopes), all_scopes: starts.flatMap(item => item.all_scopes),
        watch_roots: [...new Set(starts.flatMap(item => item.watch_roots))] });
      for (const batch of batches) { check(); await event(batch); }
      check();
      await event({ version: 1, type: "index_complete", request_id: request.request_id, project_id: request.project_id,
        change_seq: request.change_seq, nodes, edges });
    } finally { this.cancelled.delete(request.request_id); }
  }
  private async python(request: IndexRequest, event: (event: IndexEvent) => Promise<void>): Promise<void> {
    const python = await interpreter(request.interpreter_root ?? request.root_path);
    if (this.cancelled.has(request.request_id) || this.stopping) throw new Error("Analysis cancelled.");
    const paths = [...this.resourceDirs.map(dir => path.join(dir, "python-analyzer", "worker.py")), path.resolve(__dirname, "../../../packages/python-analyzer/worker.py")];
    let script: string | undefined;
    for (const candidate of paths) if (await fs.stat(candidate).then(s => s.isFile(), () => false)) { script = candidate; break; }
    if (!script) throw new Error("Python analyzer is missing from application resources.");
    const child = spawn(python, ["-I", "-u", script], { windowsHide: true, stdio: "pipe" });
    this.child = child;
    let stderr = "", completed = false, ready = false;
    child.stderr.on("data", chunk => { stderr = (stderr + chunk).slice(-8000); });
    const exited = new Promise<number | null>((resolve, reject) => { child.once("error", reject); child.once("exit", resolve); });
    try {
      for await (const line of createInterface({ input: child.stdout, crlfDelay: Infinity })) {
        if (Buffer.byteLength(line) > 2 * 1024 * 1024) throw new Error("Analyzer frame exceeds 2 MiB");
        const item = JSON.parse(line) as IndexEvent;
        if (item.version !== 1) throw new Error("Unsupported analyzer protocol");
        if (!ready) {
          if (item.type !== "ready") throw new Error("Python analyzer did not send ready");
          ready = true;
          child.stdin.write(JSON.stringify(request) + "\n");
          continue;
        }
        if (!("request_id" in item) || item.request_id !== request.request_id || item.project_id !== request.project_id) throw new Error("Python analyzer request mismatch");
        if (item.type === "error") throw new Error(item.message);
        await event(item);
        if (item.type === "index_complete") { completed = true; break; }
      }
      if (!completed) throw new WorkerCrashError(`Python analyzer exited unexpectedly. ${stderr}`);
    } finally {
      child.stdin.end(JSON.stringify({ version: 1, type: "shutdown" }) + "\n");
      const timer = setTimeout(() => child.kill(), 5000);
      await exited.catch(() => null); clearTimeout(timer);
      if (this.child === child) this.child = null;
    }
  }
  cancel(id: string): void {
    this.cancelled.add(id);
    this.csharp.cancel(id);
    this.child?.stdin.write(JSON.stringify({ version: 1, type: "cancel", request_id: id }) + "\n");
  }
  async close(): Promise<void> { this.stopping = true; this.child?.kill(); await this.csharp.close(); }
}
