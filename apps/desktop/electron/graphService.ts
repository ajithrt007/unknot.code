import * as chokidar from "chokidar";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { GitDiffService } from "./gitDiffService";
import type { DiffRequest, DiffStatus, RepositoryStatus } from "./types";
import { DatabaseService } from "./databaseService";
import { AnalyzerWorkers, languages } from "./analyzers";
import { IndexScheduler, type IndexStatus } from "./indexScheduler";
import { ExplanationError, selectionText, type ExplanationContext } from "./explanationContext";
import type { ExplanationRequest, SelectionExplanationRequest, LoadedGraph, LoadProgress, MethodSource } from "./types";

export class GraphService {
  private gitDiff!: GitDiffService;
  private blocked = new Set<string>();
  private closing = new Map<string, Promise<void>>();
  onRepositoryStatus: ((status: RepositoryStatus) => void) | null = null;
  onDiffStatus: ((status: DiffStatus) => void) | null = null;
  private database!: DatabaseService;
  private scheduler!: IndexScheduler;
  private watchers = new Map<string, chokidar.FSWatcher>();
  private watchedPaths = new WeakMap<chokidar.FSWatcher, Set<string>>();
  private progress = new Map<string, (progress: LoadProgress) => void>();
  private pendingFileWrites = new Map<string, Promise<void>>();
  private sourceSnapshots = new Map<string, { text: string; version: string; start: number; end: number }>();
  onIndexStatus: ((status: IndexStatus) => void) | null = null;

  async init(userDataDir: string, resourceDirs: string[]): Promise<void> {
    this.database = new DatabaseService(userDataDir);
    await this.database.ready;
    this.scheduler = new IndexScheduler(this.database, new AnalyzerWorkers(resourceDirs));
    this.gitDiff = new GitDiffService(this.database, this.scheduler, {
      block: (ids, blocked) => { for (const id of ids) { if (blocked) this.blocked.add(id); else this.blocked.delete(id); } },
      drain: async () => { await Promise.all([...this.pendingFileWrites.values()]); },
      invalidate: async ids => {
        for (const id of ids) {
          for (const key of this.sourceSnapshots.keys()) if (key.startsWith(id + "\0")) this.sourceSnapshots.delete(key);
          await this.database.graph("clearFocusCache", id);
        }
      },
    });
    this.gitDiff.onRepository = status => this.onRepositoryStatus?.(status);
    this.gitDiff.onDiff = status => this.onDiffStatus?.(status);
    this.scheduler.onStatus = status => { this.gitDiff.indexed(status); this.onIndexStatus?.(status); };
    this.scheduler.onEvent = async event => {
      if (event.type === "index_started") {
        const watcher = this.watchers.get(event.project_id);
        if (watcher) {
          const known = this.watchedPaths.get(watcher)!;
          const additional = event.watch_roots.flatMap(root => [root, ...this.ancestorConfigPaths(root)])
            .filter(file => { if (known.has(file)) return false; known.add(file); return true; });
          // Re-adding missing config paths can emit false deletions and restart indexing.
          if (additional.length) watcher.add(additional);
        }
      } else if (event.type === "progress" || event.type === "warning") {
        const root = await this.database.registry("byId", event.project_id);
        this.progress.get(event.project_id)?.({ target: root.path, stage: event.type === "warning" ? "warning" : event.stage, detail: event.type === "warning" ? `${event.code}: ${event.message}` : event.detail, current: 0, total: 0 });
      }
    };
  }
  listProjects() { return this.database.registry("list"); }
  async openProject(input: string, progress: (progress: LoadProgress) => void): Promise<LoadedGraph> {
    const canonical = await fs.realpath(input);
    const found = await languages(canonical);
    if (!found.python && !found.csharp) throw new Error("No Python files or C# projects found.");
    const project = await this.database.registry("upsert", canonical);
    return this.loadProject(project.id, progress);
  }
  async loadProject(projectId: string, progress: (progress: LoadProgress) => void): Promise<LoadedGraph> {
    await this.closing.get(projectId);
    const project = await this.database.registry("byId", projectId);
    await fs.access(project.path);
    if (!this.scheduler.has(projectId)) {
      this.scheduler.open(projectId, project.path);
      this.progress.set(projectId, progress);
      try {
        await this.installWatcher(projectId, project.path);
        await this.gitDiff.open(projectId, project.path);
        const state = await this.database.graph("state", projectId);
        // Watch before indexing so changes during the initial pass are not missed.
        const completed = state.indexed ? null : this.scheduler.wait(projectId);
        this.scheduler.enqueue(projectId, undefined, true, true);
        if (completed) await completed;
      } catch (error) {
        await this.closeProject(projectId);
        throw error;
      }
    }
    return this.loaded(projectId);
  }
  private async loaded(projectId: string): Promise<LoadedGraph> {
    const [project, state] = await Promise.all([
      this.database.registry("byId", projectId), this.database.graph("snapshot", projectId),
    ]);
    return { project_id: projectId, source_path: project.path, graph: state.graph, revision: state.revision, status: state.status, error: state.error, warnings: this.scheduler.warnings(projectId) };
  }
  async refreshProject(projectId: string): Promise<LoadedGraph> {
    this.requireOpen(projectId);
    const completed = this.scheduler.wait(projectId);
    this.scheduler.enqueue(projectId, undefined, true, true);
    await completed;
    return this.loaded(projectId);
  }
  async closeProject(projectId: string): Promise<void> {
    const existing = this.closing.get(projectId);
    if (existing) return existing;
    const work = this.closeProjectNow(projectId);
    this.closing.set(projectId, work);
    try { await work; } finally { this.closing.delete(projectId); }
  }
  private async closeProjectNow(projectId: string): Promise<void> {
    await this.gitDiff.close(projectId);
    this.blocked.delete(projectId);
    const watcher = this.watchers.get(projectId);
    this.watchers.delete(projectId);
    this.progress.delete(projectId);
    for (const key of this.sourceSnapshots.keys()) if (key.startsWith(projectId + "\0")) this.sourceSnapshots.delete(key);
    try {
      await watcher?.close();
      await this.scheduler.close(projectId);
    } finally {
      await this.database.graph("clearFocusCache", projectId);
    }
  }
  async deleteProject(projectId: string): Promise<void> {
    await this.closeProject(projectId);
    await this.database.registry("remove", projectId);
  }
  setActiveProject(projectId: string | null): void { this.scheduler.setActive(projectId); }
  roots(projectId: string) { this.requireOpen(projectId); return this.loaded(projectId); }
  focus(projectId: string, id: string) { this.requireOpen(projectId); return this.database.graph("focus", projectId, id); }
  classes(projectId: string) { this.requireOpen(projectId); return this.database.graph("classes", projectId); }
  classMethods(projectId: string, id: string) { this.requireOpen(projectId); return this.database.graph("methods", projectId, id); }
  symbols(projectId: string, query: string) { this.requireOpen(projectId); return this.database.graph("symbols", projectId, query); }
  completions(projectId: string, query: string) { this.requireOpen(projectId); return this.database.graph("symbols", projectId, query, true); }
  searchMethods(projectId: string, query: string) { this.requireOpen(projectId); return this.database.graph("search", projectId, query); }
  methodFlow(projectId: string, id: string, revision: string) {
    this.requireOpen(projectId);
    if (![projectId, id, revision].every(value => typeof value === "string" && value.length > 0)) throw new Error("Invalid execution flow request");
    return this.database.graph("methodFlow", projectId, id, revision);
  }
  private requireOpen(projectId: string): void {
    if (!this.scheduler.has(projectId)) throw new Error("Project is closed");
    if (this.blocked.has(projectId)) throw new Error("Updating after branch switch. Wait for indexing.");
  }
  async methodSource(projectId: string, id: string): Promise<MethodSource> {
    this.requireOpen(projectId);
    const { method, text, editor_metadata } = await this.database.graph("source", projectId, id);
    await this.pendingFileWrites.get(method.file_path)?.catch(() => undefined);
    const source = await fs.readFile(method.file_path, "utf8");
    const lines = source.split(/\r?\n/);
    const span = lines.slice(method.location.start_line - 1, method.location.end_line);
    if (span.length) {
      span[span.length - 1] = span[span.length - 1].slice(0, method.location.end_column - 1);
      span[0] = span[0].slice(method.location.start_column - 1);
    }
    if (span.join("\n") !== text.replace(/\r\n/g, "\n")) throw new Error("Source is newer than the graph. Wait for indexing, then select the method again.");
    const version = this.sourceVersion(source);
    this.sourceSnapshots.set(projectId + "\0" + id, {
      text: source, version, start: method.location.start_line - 1, end: method.location.end_line,
    });
    return { code: lines.slice(method.location.start_line - 1, method.location.end_line).join("\n"), start_line: method.location.start_line, version, editor_metadata };
  }
  async explanationContext(request: ExplanationRequest | SelectionExplanationRequest): Promise<ExplanationContext> {
    const stale = () => new ExplanationError("stale", "Source or graph changed. Reload the method before explaining it.");
    if (!request || [request.request_id, request.project_id, request.id, request.revision, request.source_version].some(value => typeof value !== "string" || !value)) throw stale();
    try {
      this.requireOpen(request.project_id);
      const before = await this.database.graph("state", request.project_id);
      if (before.revision !== request.revision) throw stale();
      const source = await this.methodSource(request.project_id, request.id);
      if (source.version !== request.source_version) throw stale();
      const graph = await this.focus(request.project_id, request.id);
      const method = graph.methods[request.id];
      if (!method) throw stale();
      const file = await fs.readFile(method.file_path, "utf8");
      if (this.sourceVersion(file) !== request.source_version) throw stale();
      const after = await this.database.graph("state", request.project_id);
      if (after.revision !== request.revision) throw stale();
      this.requireOpen(request.project_id);
      const selection = "selection" in request ? request.selection : undefined;
      if ("selection" in request && (!selection || typeof selection !== "object")) throw stale();
      return { graph, method: source.code, file, selection, language: method.file_path.toLowerCase().endsWith(".py") ? "python" : "csharp",
        selected_text: selection ? selectionText(file, selection, method.location.start_line, method.location.end_line) : undefined };
    } catch (error) {
      if (error instanceof ExplanationError) throw error;
      throw stale();
    }
  }
  async saveMethodSource(projectId: string, id: string, code: string, version: string): Promise<MethodSource> {
    this.requireOpen(projectId);
    const method = await this.database.graph("node", projectId, id);
    const filePath = method.file_path;
    const key = projectId + "\0" + id;
    const previous = this.pendingFileWrites.get(filePath) ?? Promise.resolve();
    const operation = previous.catch(() => undefined).then(async () => {
      if (this.blocked.has(projectId)) throw new Error("A branch switch is in progress.");
      const expected = this.sourceSnapshots.get(key);
      const source = await fs.readFile(filePath, "utf8");
      if (!expected || version !== expected.version || source !== expected.text) throw new Error("Source changed since it was loaded. Reload the method before saving.");
      const lines = source.split(/\r?\n/);
      const { start, end } = expected;
      if (start < 0 || start >= end || end > lines.length) throw new Error("Method source range is no longer valid. Reload first.");
      const newline = source.includes("\r\n") ? "\r\n" : "\n";
      const replacement = code.split(/\r?\n/);
      lines.splice(start, end - start, ...replacement);
      const next = lines.join(newline);
      await fs.writeFile(filePath, next);
      const nextVersion = this.sourceVersion(next);
      this.sourceSnapshots.set(key, { text: next, version: nextVersion, start, end: start + replacement.length });
      this.scheduler.enqueue(projectId, filePath);
      return { code, start_line: start + 1, version: nextVersion };
    });
    const completion = operation.then(() => undefined, () => undefined);
    this.pendingFileWrites.set(filePath, completion);
    try { return await operation; } finally {
      if (this.pendingFileWrites.get(filePath) === completion) this.pendingFileWrites.delete(filePath);
    }
  }
  private sourceVersion(source: string): string { return createHash("sha256").update(source).digest("hex"); }
  private async installWatcher(id: string, input: string): Promise<void> {
    const stat = await fs.stat(input);
    const root = stat.isDirectory() ? input : path.dirname(input);
    const paths = [root, ...this.ancestorConfigPaths(root)];
    const watcher = chokidar.watch(paths, {
      ignoreInitial: true, ignored: /(^|[/\\])(\.git|bin|obj|node_modules|\.venv|venv|env|__pycache__|build|dist|\.tox|\.mypy_cache|\.pytest_cache|site-packages)([/\\]|$)/,
      awaitWriteFinish: { stabilityThreshold: 200, pollInterval: 100 },
    });
    const changed = (event: string, file: string) => {
      const basename = path.basename(file).toLowerCase();
      const relevant = /\.(py|cs|csproj|sln|props|targets)$/.test(basename) || ["global.json", "nuget.config", "packages.lock.json", "pyproject.toml", "setup.cfg", "setup.py", "requirements.txt"].includes(basename);
      if (!relevant) return;
      this.scheduler.enqueue(id, path.resolve(file), event !== "change" || !basename.endsWith(".cs"));
    };
    watcher.on("all", changed);
    watcher.on("error", error => this.onIndexStatus?.({ project_id: id, status: "error", error: String(error) }));
    this.watchers.set(id, watcher);
    this.watchedPaths.set(watcher, new Set(paths));
    // Chokidar's initial scan must finish before the indexing snapshot starts.
    await new Promise<void>((resolve, reject) => { watcher.once("ready", resolve); watcher.once("error", reject); });
  }
  private ancestorConfigPaths(root: string): string[] {
    const configs: string[] = [];
    for (let directory = path.dirname(root); ; directory = path.dirname(directory)) {
      for (const name of ["global.json", "NuGet.Config", "nuget.config", "Directory.Build.props", "Directory.Build.targets", "Directory.Packages.props"])
        configs.push(path.join(directory, name));
      if (path.dirname(directory) === directory) break;
    }
    return configs;
  }
  async gitContext(projectId: string) { await this.gitDiff.poll(); return this.gitDiff.context(projectId); }
  checkoutBranch(projectId: string, ref: string) { return this.gitDiff.checkout(projectId, ref); }
  setDiff(projectId: string, request: DiffRequest | null) { this.gitDiff.configure(projectId, request); }
  diffGraph(projectId: string, comparison: string, selected?: string | null) { this.requireOpen(projectId); return this.gitDiff.graph(projectId, comparison, selected); }
  methodDiffSource(projectId: string, comparison: string, id: string) { this.requireOpen(projectId); return this.gitDiff.methodSource(projectId, comparison, id); }
  baselineSource(projectId: string, comparison: string, id: string) { return this.gitDiff.source(projectId, comparison, id); }
  pollGit() { return this.gitDiff.poll(); }
  async dispose(): Promise<void> {
    await Promise.allSettled([...this.closing.values()]);
    await this.gitDiff.dispose();
    await Promise.all([...this.watchers.values()].map(watcher => watcher.close()));
    this.watchers.clear();
    await this.scheduler.dispose();
    await Promise.allSettled([...this.pendingFileWrites.values()]);
    await this.database.close();
  }
}
