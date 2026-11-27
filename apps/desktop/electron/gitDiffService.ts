import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { baselineCommit, discoverRepository, exportCommit, gitContext, switchBranch, git } from "./git";
import type { DatabaseService } from "./databaseService";
import type { IndexScheduler, IndexStatus } from "./indexScheduler";
import type { AnalysisWarning, MethodDiffSource, DiffGraph, DiffRequest, DiffStatus, GitContext, RepositoryStatus } from "./types";

interface Session {
  input: string; root: string | null; context: GitContext | null; generation: number;
  request?: DiffRequest; comparisonId?: string; controller?: AbortController; work?: Promise<void>;
  files?: string[]; cache?: { sha: string | null; id: string; warnings: AnalysisWarning[] }; result?: DiffGraph; refreshing: boolean; unavailable?: string;
}
interface Host {
  block(ids: string[], blocked: boolean): void;
  drain(ids: string[]): Promise<void>;
  invalidate(ids: string[]): Promise<void>;
}
export class GitDiffService {
  private sessions = new Map<string, Session>();
  private locked = new Set<string>();
  private epochs = new Map<string, number>();
  private polling: Promise<void> | null = null;
  onRepository: ((status: RepositoryStatus) => void) | null = null;
  onDiff: ((status: DiffStatus) => void) | null = null;
  constructor(private db: DatabaseService, private scheduler: IndexScheduler, private host: Host) {}
  async open(project: string, input: string): Promise<void> {
    if (this.sessions.has(project)) return;
    const root = await discoverRepository(input);
    const context = root ? await gitContext(root).catch(() => null) : null;
    this.sessions.set(project, { input, root, context, generation: 0, refreshing: false });
  }
  private session(project: string): Session {
    const session = this.sessions.get(project);
    if (!session) throw new Error("Project is closed.");
    return session;
  }
  private emitRepository(project: string, error?: string): void {
    const s = this.session(project);
    this.onRepository?.({ project_id: project, context: s.context, switching: !!s.root && this.locked.has(s.root), refreshing: s.refreshing, error, unavailable: s.unavailable });
  }
  async context(project: string): Promise<GitContext | null> {
    const s = this.session(project);
    if (s.root) return gitContext(s.root);
    else {
      s.root = await discoverRepository(s.input);
      s.context = s.root ? await gitContext(s.root) : null;
    }
    return s.context;
  }
  async checkout(project: string, ref: string): Promise<void> {
    const context = await this.context(project);
    if (!context) throw new Error("This project is not in a Git repository.");
    if (this.locked.has(context.root)) throw new Error("A branch switch is already running.");
    if (ref === `refs/heads/${context.branch}`) return;
    this.locked.add(context.root);
    this.epochs.set(context.root, (this.epochs.get(context.root) ?? 0) + 1);
    const ids = [...this.sessions].filter(([, s]) => s.root === context.root).map(([id]) => id);
    let switched = false;
    try {
      this.host.block(ids, true);
      for (const id of ids) { const s = this.session(id); s.generation++; s.controller?.abort(); this.emitRepository(id); }
      await this.host.drain(ids);
      await this.scheduler.pause(ids);
      await switchBranch(context, ref);
      switched = true;
      const fresh = await gitContext(context.root);
      for (const id of ids) { const s = this.sessions.get(id); if (s) { s.context = fresh; s.refreshing = true; s.result = undefined; } }
      await this.host.invalidate(ids);
    } finally {
      this.locked.delete(context.root);
      this.epochs.set(context.root, (this.epochs.get(context.root) ?? 0) + 1);
      if (!switched) this.host.block(ids, false);
      for (const id of ids) if (this.sessions.has(id)) this.emitRepository(id);
      this.scheduler.resume(ids);
    }
  }
  indexed(status: IndexStatus): void {
    const s = this.sessions.get(status.project_id);
    if (!s) return;
    if (status.revision || status.status === "error") {
      if (status.revision) s.unavailable = undefined;
      else if (s.refreshing) s.unavailable = status.error ?? "Project unavailable on this branch.";
      if (!s.unavailable) this.host.block([status.project_id], false);
      s.refreshing = false;
      this.emitRepository(status.project_id, status.error);
    }
    if (["queued", "indexing"].includes(status.status)) {
      s.generation++; s.controller?.abort();
      if (s.request) this.onDiff?.({ project_id: status.project_id, comparison_id: "", status: "updating" });
    } else if (status.revision && s.request) this.start(status.project_id);
    else if (status.status === "error" && s.request) this.onDiff?.({ project_id: status.project_id, comparison_id: "", status: "error", error: status.error ?? "Current code could not be indexed." });
  }
  configure(project: string, request: DiffRequest | null): void {
    const s = this.session(project);
    if (request && (!["uncommitted", "branch"].includes(request.mode) || request.mode === "branch" && typeof request.target_ref !== "string"))
      throw new Error("Choose a comparison branch.");
    s.generation++; s.controller?.abort(); s.request = request ?? undefined;
    if (request) this.start(project);
    else this.onDiff?.({ project_id: project, comparison_id: "", status: "idle" });
  }
  private start(project: string): void {
    const s = this.session(project);
    s.generation++; s.controller?.abort();
    const generation = s.generation; const request = s.request;
    if (!request || s.refreshing || s.root && this.locked.has(s.root)) return;
    const controller = new AbortController(); s.controller = controller;
    const comparison = randomUUID(); s.comparisonId = comparison;
    const current = () => this.sessions.get(project) === s && s.generation === generation && !controller.signal.aborted;
    this.onDiff?.({ project_id: project, comparison_id: comparison, status: "updating" });
    // Wait for cancelled exports/ingestion to finish before reusing the cache.
    const previous = s.work;
    const work = (async () => {
      await previous?.catch(() => undefined);
      if (!current()) return;
      const state = await this.db.graph("state", project);
      if (["queued", "indexing"].includes(state.status)) return;
      if (state.status === "error") throw new Error(state.error || "Current code could not be indexed.");
      const context = await this.context(project);
      if (!context) throw new Error("This project is not in a Git repository.");
      const files = (await git(context.root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"])).split("\0").filter(Boolean).map(file => path.join(context.root, file));
      const sha = await baselineCommit(context, request.mode === "branch" ? request.target_ref : undefined);
      const fingerprint = JSON.stringify([context.branch, context.head, request.target_ref && context.branches.find(b => b.ref === request.target_ref)]);
      if (!s.cache || s.cache.sha !== sha) {
        const warnings = new Map<string, AnalysisWarning>();
        const id = randomUUID(); let directory: string | undefined; let committed = false;
        try {
          if (sha) {
            directory = await exportCommit(context.root, sha, controller.signal);
            if (!current()) return;
            const input = path.join(directory, path.relative(context.root, s.input));
            const exists = await fs.stat(input).then(() => true, () => false);
            if (exists) await this.scheduler.baseline({ version: 1, type: "index", request_id: id, project_id: project,
              root_path: input, interpreter_root: s.input, full_index: true, changed_paths: [], change_seq: generation }, async event => {
              if (!current()) throw new Error("Comparison cancelled.");
              if (event.type === "progress" && event.stage === "load") warnings.clear();
              if (event.type === "warning") {
                const relative = path.relative(directory!, event.file_path);
                if (relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("Baseline depends on a project outside its repository.");
                const warning = { code: event.code, message: event.message, file_path: path.join(context.root, relative) };
                warnings.set(JSON.stringify(warning), warning);
              }
              if (event.type === "index_started") await this.db.diff("discard", project, id);
              if (event.type === "node_batch") {
                for (const node of event.items) {
                  const relative = path.relative(directory!, node.file_path);
                  if (relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("Baseline depends on source outside its repository.");
                  node.file_path = path.join(context.root, relative);
                  node.location.file_path = node.file_path;
                }
              }
              if (event.type === "node_batch" || event.type === "edge_batch") await this.db.diff("ingest", project, id, event);
            }, controller.signal);
          }
          if (!current()) return;
          s.cache = { sha, id, warnings: [...warnings.values()] }; committed = true;
          await this.db.diff("clear", project, id);
        } finally {
          if (!committed) await this.db.diff("discard", project, id);
          if (directory) await fs.rm(directory, { recursive: true, force: true });
        }
      }
      if (!current()) return;
      const fresh = await gitContext(context.root);
      const actual = await baselineCommit(fresh, request.mode === "branch" ? request.target_ref : undefined);
      if (actual !== sha || fingerprint !== JSON.stringify([fresh.branch, fresh.head, request.target_ref && fresh.branches.find(b => b.ref === request.target_ref)]))
        throw new Error("Git changed during comparison. Refresh the comparison.");
      const result = await this.db.diff("compare", project, s.cache!.id, sha, comparison, undefined, files);
      if (!current() || result.revision !== state.revision) return;
      result.warnings = s.cache!.warnings;
      s.files = files; s.result = result;
      this.onDiff?.({ project_id: project, comparison_id: comparison, status: "ready", result });
    })().catch(error => {
      if (current()) this.onDiff?.({ project_id: project, comparison_id: comparison, status: "error", error: (error as Error).message });
    });
    s.work = work;
  }
  async graph(project: string, comparison: string, selected?: string | null): Promise<DiffGraph> {
    const s = this.session(project);
    if (!s.result || !s.cache || comparison !== s.result.comparison_id) throw new Error("Comparison is outdated.");
    const result = await this.db.diff("compare", project, s.cache.id, s.cache.sha, comparison, selected, s.files);
    if (s.result?.comparison_id !== comparison || result.revision !== s.result.revision) throw new Error("Comparison is outdated.");
    result.warnings = s.cache.warnings;
    return result;
  }
  async source(project: string, comparison: string, id: string) {
    const s = this.session(project);
    if (!s.result || !s.cache || s.result.comparison_id !== comparison || s.result.node_changes[id] !== "removed") throw new Error("Historical selection is outdated.");
    return this.db.diff("source", project, s.cache.id, id);
  }
  async methodSource(project: string, comparison: string, id: string): Promise<MethodDiffSource> {
    const s = this.session(project);
    const result = s.result, cache = s.cache, generation = s.generation;
    const change = result?.node_changes[id];
    if (!result || !cache || !change || result.comparison_id !== comparison || s.comparisonId !== comparison || s.controller?.signal.aborted)
      throw new Error("Comparison is outdated.");
    const source = await this.db.diff("methodSource", project, cache.id, id);
    const state = await this.db.graph("state", project);
    if (this.sessions.get(project) !== s || s.generation !== generation || s.result !== result
      || s.controller?.signal.aborted || state.revision !== result.revision || ["queued", "indexing", "error"].includes(state.status))
      throw new Error("Comparison is outdated.");
    return { ...source, change, baseline_sha: cache.sha, comparison_id: comparison };
  }
  poll(): Promise<void> {
    if (this.polling) return this.polling;
    this.polling = this.pollOnce().finally(() => { this.polling = null; });
    return this.polling;
  }
  private async pollOnce(): Promise<void> {
    const roots = new Set([...this.sessions.values()].map(s => s.root).filter((root): root is string => !!root));
    for (const root of roots) {
      if (this.locked.has(root)) continue;
      const epoch = this.epochs.get(root) ?? 0;
      const fresh = await gitContext(root).catch(() => null);
      if (this.locked.has(root) || epoch !== (this.epochs.get(root) ?? 0)) continue;
      if (!fresh) {
        for (const [id, s] of this.sessions) if (s.root === root) {
          s.context = null; s.generation++; s.controller?.abort(); s.request = undefined;
          this.emitRepository(id);
        }
        continue;
      }
      const entries = [...this.sessions].filter(([, s]) => s.root === root);
      const changed = entries.some(([, s]) => s.context?.head !== fresh.head || s.context?.branch !== fresh.branch);
      const ids = entries.map(([id]) => id);
      if (changed) {
        this.locked.add(root);
        try {
          this.host.block(ids, true);
          for (const [, s] of entries) { s.generation++; s.controller?.abort(); s.refreshing = true; s.result = undefined; }
          await this.host.drain(ids);
          await this.scheduler.pause(ids);
          await this.host.invalidate(ids);
        } finally { this.locked.delete(root); this.scheduler.resume(ids); }
      }
      for (const [id, s] of entries) {
        const refsChanged = JSON.stringify(s.context) !== JSON.stringify(fresh);
        s.context = fresh; this.emitRepository(id);
        if (!changed && refsChanged && s.request) this.start(id);
      }
    }
  }
  async close(project: string): Promise<void> {
    const s = this.sessions.get(project);
    if (!s) return;
    // Finish cancelled ingestion before deleting this project's temporary rows.
    s.generation++; s.controller?.abort(); this.sessions.delete(project);
    await s.work;
    await this.db.diff("clear", project);
  }
  async dispose(): Promise<void> {
    await this.polling;
    await Promise.all([...this.sessions.keys()].map(project => this.close(project)));
  }
}
