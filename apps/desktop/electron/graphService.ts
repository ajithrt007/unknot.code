// In-memory graph state + filesystem watching.

import * as chokidar from "chokidar";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { analyzePath, type ProgressFn } from "./analyzer";
import { ProjectStore } from "./store";
import {
  calleesOf,
  callersOf,
  type LoadedGraph,
  type MethodGraph,
  type MethodSource,
  type SearchMatch,
} from "./types";

const MAX_SEARCH_LINES_PER_METHOD = 5;
const MAX_SEARCH_RESULTS = 100;
const SEARCH_READ_CONCURRENCY = 8;

export class GraphService {
  private graphs = new Map<string, LoadedGraph>();
  private watchers = new Map<string, chokidar.FSWatcher>();
  private pendingFileWrites = new Map<string, Promise<void>>();
  private store: ProjectStore | null = null;
  private resourceDirs: string[] = [];

  init(userDataDir: string, resourceDirs: string[]): void {
    this.store = new ProjectStore(userDataDir);
    this.resourceDirs = resourceDirs;
  }

  private db(): ProjectStore {
    if (!this.store) throw new Error("project store not initialized");
    return this.store;
  }

  listProjects() {
    return this.db().list();
  }

  async openProject(inputPath: string, progress: ProgressFn): Promise<LoadedGraph> {
    let canonical: string;
    try {
      canonical = await fs.realpath(inputPath);
    } catch {
      throw new Error(`cannot open ${inputPath}: path does not exist`);
    }
    const project = this.db().upsert(canonical);
    const loaded = await this.analyze(project.id, canonical, progress);
    await this.installWatcher(project.id, canonical);
    return loaded;
  }

  async loadProject(projectId: string, progress: ProgressFn): Promise<LoadedGraph> {
    const cached = this.graphs.get(projectId);
    if (cached) return cached;
    const project = this.db().byId(projectId);
    try {
      await fs.access(project.path);
    } catch {
      throw new Error(`project unavailable: ${project.path}`);
    }
    const loaded = await this.analyze(project.id, project.path, progress);
    await this.installWatcher(project.id, project.path);
    return loaded;
  }

  async refreshProject(projectId: string): Promise<LoadedGraph> {
    const project = this.db().byId(projectId);
    return this.analyze(project.id, project.path, () => undefined);
  }

  deleteProject(projectId: string): void {
    this.closeProject(projectId);
    this.db().remove(projectId);
  }

  closeProject(projectId: string): void {
    this.graphs.delete(projectId);
    const watcher = this.watchers.get(projectId);
    if (watcher) {
      void watcher.close().catch(() => undefined);
      this.watchers.delete(projectId);
    }
  }

  method(projectId: string, id: string) {
    const graph = this.current(projectId).graph;
    const node = graph.methods[id];
    if (!node) throw new Error(`method not found: ${id}`);
    return node;
  }

  callers(projectId: string, id: string) {
    return callersOf(this.current(projectId).graph, id);
  }

  callees(projectId: string, id: string) {
    return calleesOf(this.current(projectId).graph, id);
  }

  async methodSource(projectId: string, id: string): Promise<MethodSource> {
    const method = this.method(projectId, id);
    let source: string;
    try {
      await this.waitForPendingWrite(method.file_path);
      source = await fs.readFile(method.file_path, "utf8");
    } catch (e) {
      throw new Error(`cannot read source: ${(e as Error).message}`);
    }
    const lines = source.split(/\r?\n/);
    const start = Math.max(0, method.location.start_line - 1);
    const end = Math.min(lines.length, method.location.end_line);
    return {
      code: lines.slice(start, end).join("\n"),
      start_line: method.location.start_line,
    };
  }

  async saveMethodSource(projectId: string, id: string, code: string): Promise<void> {
    const method = this.method(projectId, id);
    const filePath = method.file_path;
    const previous = this.pendingFileWrites.get(filePath) ?? Promise.resolve();
    const operation = previous.catch(() => undefined).then(async () => {
      let source: string;
      try {
        source = await fs.readFile(filePath, "utf8");
      } catch (e) {
        throw new Error(`cannot read source: ${(e as Error).message}`);
      }
      const lines = source.split(/\r?\n/);
      const start = Math.max(0, method.location.start_line - 1);
      const end = Math.min(lines.length, method.location.end_line);
      if (start >= lines.length || end > lines.length || start >= end) {
        throw new Error(
          "method source range is no longer valid; refresh the graph first",
        );
      }
      const replacement = code.split(/\r?\n/);
      lines.splice(start, end - start, ...replacement);
      const trailingNewline = source.endsWith("\n");
      let next = lines.join("\n");
      if (trailingNewline) next += "\n";
      try {
        await fs.writeFile(filePath, next);
      } catch (e) {
        throw new Error(`cannot write source: ${(e as Error).message}`);
      }
    });
    this.pendingFileWrites.set(filePath, operation);
    try {
      await operation;
    } finally {
      if (this.pendingFileWrites.get(filePath) === operation) {
        this.pendingFileWrites.delete(filePath);
      }
    }
  }

  async searchMethods(projectId: string, query: string): Promise<SearchMatch[]> {
    const needle = query.trim().toLowerCase();
    if (!needle) return [];
    const graph = this.current(projectId).graph;
    const methods = Object.values(graph.methods).sort((a, b) =>
      a.display_name.localeCompare(b.display_name),
    );
    const filePaths = [...new Set(methods.map((method) => method.file_path))];
    const sources = new Map<string, string>();
    let nextPath = 0;
    const readNext = async (): Promise<void> => {
      for (;;) {
        const index = nextPath++;
        if (index >= filePaths.length) return;
        const filePath = filePaths[index];
        try {
          await this.waitForPendingWrite(filePath);
          sources.set(filePath, await fs.readFile(filePath, "utf8"));
        } catch {
          // A missing or unreadable source file contributes no matches.
        }
      }
    };
    await Promise.all(
      Array.from(
        { length: Math.min(SEARCH_READ_CONCURRENCY, filePaths.length) },
        readNext,
      ),
    );
    const out: SearchMatch[] = [];
    for (const method of methods) {
      if (out.length >= MAX_SEARCH_RESULTS) break;
      const source = sources.get(method.file_path);
      if (source === undefined) continue;
      const lines = source.split(/\r?\n/);
      for (const [line_number, line_text] of findLineMatches(
        lines,
        method.location.start_line,
        method.location.end_line,
        needle,
        MAX_SEARCH_LINES_PER_METHOD,
      )) {
        out.push({ method, line_number, line_text });
        if (out.length >= MAX_SEARCH_RESULTS) break;
      }
    }
    return out;
  }

  onFilesChanged: ((projectId: string) => void) | null = null;

  dispose(): void {
    for (const watcher of this.watchers.values()) {
      void watcher.close().catch(() => undefined);
    }
    this.watchers.clear();
    this.graphs.clear();
    this.pendingFileWrites.clear();
    this.store?.close();
    this.store = null;
  }

  private current(projectId: string): LoadedGraph {
    const loaded = this.graphs.get(projectId);
    if (!loaded) throw new Error(`project not open: ${projectId}`);
    return loaded;
  }

  private async analyze(
    projectId: string,
    inputPath: string,
    progress: ProgressFn,
  ): Promise<LoadedGraph> {
    let graph: MethodGraph;
    try {
      graph = await analyzePath(inputPath, progress, this.resourceDirs);
    } catch (e) {
      throw new Error((e as Error).message);
    }
    const loaded: LoadedGraph = {
      project_id: projectId,
      source_path: inputPath,
      graph,
    };
    this.graphs.set(projectId, loaded);
    return loaded;
  }

  private async installWatcher(
    projectId: string,
    projectPath: string,
  ): Promise<void> {
    if (this.watchers.has(projectId)) return;
    let root = projectPath;
    try {
      if (!(await fs.stat(projectPath)).isDirectory()) {
        root = path.dirname(projectPath);
      }
    } catch {
      return;
    }
    const watcher = chokidar.watch(root, {
      ignored: (p, stats) => {
        if (p.includes(`${path.sep}.git${path.sep}`) || p.endsWith(`${path.sep}.git`)) return true;
        if (p.includes(`${path.sep}bin${path.sep}`) || p.includes(`${path.sep}obj${path.sep}`)) return true;
        if (stats?.isFile()) {
          return !/\.(cs|csproj|sln|props|targets)$/i.test(p);
        }
        return false;
      },
      ignoreInitial: true,
      persistent: true,
    });
    const fire = () => this.onFilesChanged?.(projectId);
    watcher.on("add", fire).on("change", fire).on("unlink", fire);
    // Don't overwrite a closer watcher installed concurrently.
    if (!this.watchers.has(projectId)) this.watchers.set(projectId, watcher);
    else void watcher.close().catch(() => undefined);
  }

  private async waitForPendingWrite(filePath: string): Promise<void> {
    const pending = this.pendingFileWrites.get(filePath);
    if (pending) await pending.catch(() => undefined);
  }
}

function findLineMatches(
  allLines: string[],
  startLine: number,
  endLine: number,
  needle: string,
  max: number,
): Array<[number, string]> {
  const start = Math.max(0, startLine - 1);
  const end = Math.min(allLines.length, endLine);
  if (start >= end || start >= allLines.length || max === 0) return [];
  const out: Array<[number, string]> = [];
  for (let i = start; i < end && out.length < max; i++) {
    const line = allLines[i];
    if (line.toLowerCase().includes(needle)) {
      out.push([i + 1, line.trim()]);
    }
  }
  return out;
}
