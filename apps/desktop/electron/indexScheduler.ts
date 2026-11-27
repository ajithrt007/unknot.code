import type { AnalysisWarning } from "./types";
import { randomUUID } from "node:crypto";
import { WorkerCrashError } from "./bridge";
import type { AnalyzerWorkers } from "./analyzers";
import { DatabaseService } from "./databaseService";
import type { IndexEvent, IndexRequest } from "./workerProtocol";

interface Root {
  id: string; path: string; seq: number; dirty: Map<string, number>; fullAt: number;
  paused: boolean; queued: boolean; enqueuedAt: number; due: number; retries: number;
  warnings: AnalysisWarning[];
  waiters: { resolve: () => void; reject: (error: Error) => void }[];
}
interface BaselineJob {
  request: IndexRequest; event: (event: IndexEvent) => Promise<void>; signal: AbortSignal;
  resolve: () => void; reject: (error: Error) => void; interrupted: boolean; retries: number;
}
export interface IndexStatus { project_id: string; status: string; error?: string; revision?: string; warnings?: AnalysisWarning[] }
export class IndexScheduler {
  private baselineJobs: BaselineJob[] = [];
  private baselineActive: BaselineJob | null = null;
  private roots = new Map<string, Root>();
  private running: { root: Root; request: IndexRequest } | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private pumping: Promise<void> | null = null;
  private stopping = false;
  private activeId: string | null = null;
  onStatus: ((status: IndexStatus) => void) | null = null;
  onEvent: ((event: IndexEvent) => Promise<void>) | null = null;
  constructor(private db: DatabaseService, private worker: Pick<AnalyzerWorkers, "index" | "cancel" | "close">) {}
  open(id: string, path: string): void {
    if (this.roots.has(id)) return;
    this.roots.set(id, { id, path, seq: 0, dirty: new Map(), fullAt: 0, paused: false, queued: false, enqueuedAt: 0, due: 0, retries: 0, warnings: [], waiters: [] });
  }
  warnings(id: string): AnalysisWarning[] { return this.roots.get(id)?.warnings ?? []; }
  has(id: string): boolean { return this.roots.has(id); }
  setActive(id: string | null): void { this.activeId = id; }
  enqueue(id: string, changedPath?: string, full = false, immediate = false): void {
    const root = this.roots.get(id);
    if (!root || this.stopping) return;
    if (this.baselineActive) {
      this.baselineActive.interrupted = true;
      this.worker.cancel(this.baselineActive.request.request_id);
    }
    root.seq++;
    if (changedPath) root.dirty.set(changedPath, root.seq);
    if (full) root.fullAt = root.seq;
    if (!root.queued) root.enqueuedAt = Date.now();
    root.queued = true; root.due = Date.now() + (immediate ? 0 : 600); root.retries = 0;
    void this.status(root, "queued").catch(() => undefined);
    this.schedule();
  }
  wait(id: string): Promise<void> {
    const root = this.roots.get(id);
    if (!root) return Promise.reject(new Error("Project closed"));
    return new Promise((resolve, reject) => root.waiters.push({ resolve, reject }));
  }
  async close(id: string): Promise<void> {
    const root = this.roots.get(id);
    if (!root) return;
    this.roots.delete(id);
    for (const waiter of root.waiters) waiter.reject(new Error("Project closed"));
    root.waiters = [];
    if (this.running?.root === root) {
      this.worker.cancel(this.running.request.request_id);
      await this.pumping;
    }
    await this.db.graph("status", id, "idle");
  }
  private async status(root: Root, status: string, error?: string): Promise<void> {
    await this.db.graph("status", root.id, status, error ?? null);
    this.onStatus?.({ project_id: root.id, status, error });
  }
  private schedule(): void {
    if (this.stopping || this.pumping) return;
    if (this.timer) clearTimeout(this.timer);
    const pending = [...this.roots.values()].filter(r => r.queued && !r.paused);
    if (!pending.length && !this.baselineJobs.length) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.pumping = this.pump().catch(error => console.error("Index scheduler:", error)).finally(() => { this.pumping = null; this.schedule(); });
    }, pending.length ? Math.max(0, Math.min(...pending.map(r => r.due)) - Date.now()) : 0);
  }
  private async pump(): Promise<void> {
    const now = Date.now();
    const pending = [...this.roots.values()].filter(r => r.queued && !r.paused && r.due <= now);
    // Aged roots take precedence, so active-tab priority cannot starve others.
    pending.sort((a, b) => Number(b.enqueuedAt < now - 5000) - Number(a.enqueuedAt < now - 5000)
      || Number(b.id === this.activeId) - Number(a.id === this.activeId) || a.enqueuedAt - b.enqueuedAt);
    const root = pending[0];
    if (!root) {
      const job = this.baselineJobs.shift();
      if (!job) return;
      if (job.signal.aborted) { job.reject(new Error("Comparison cancelled.")); return; }
      this.baselineActive = job;
      try {
        await this.worker.index(job.request, job.event);
        if (job.signal.aborted) throw new Error("Comparison cancelled.");
        job.resolve();
      } catch (error) {
        if ((job.interrupted || error instanceof WorkerCrashError && job.retries++ === 0) && !job.signal.aborted && !this.stopping) {
          job.interrupted = false; this.baselineJobs.push(job);
        } else job.reject(error instanceof Error ? error : new Error(String(error)));
      } finally { this.baselineActive = null; }
      return;
    }
    root.queued = false;
    const request: IndexRequest = { version: 1, type: "index", request_id: randomUUID(), project_id: root.id,
      root_path: root.path, full_index: root.fullAt > 0, changed_paths: [...root.dirty.keys()], change_seq: root.seq };
    this.running = { root, request };
    let started: Extract<IndexEvent, { type: "index_started" }> | undefined;
    let completed = false;
    const warnings = new Map<string, AnalysisWarning>();
    try {
      await this.status(root, "indexing");
      await this.worker.index(request, async event => {
        if (this.roots.get(root.id) !== root || root.paused) return;
        if (event.type === "warning") {
          const warning = { code: event.code, message: event.message, file_path: event.file_path };
          warnings.set(JSON.stringify(warning), warning);
          await this.onEvent?.(event);
        } else if (event.type === "index_started") {
          if (started) throw new Error("Duplicate index_started");
          started = event;
          await this.onEvent?.(event);
        } else if (event.type === "node_batch" || event.type === "edge_batch") {
          if (!started?.affected_scopes.includes(event.scope_key)) throw new Error("Analyzer batch outside affected scopes");
          await this.db.graph("ingest", event);
        } else if (event.type === "index_complete") {
          if (!started || event.change_seq !== request.change_seq) throw new Error("Invalid index completion");
          completed = true;
        } else await this.onEvent?.(event);
      });
      if (this.roots.get(root.id) !== root || root.paused) return;
      if (!completed || !started) throw new Error("Analyzer ended without completion");
      if (root.seq !== request.change_seq) {
        await this.db.graph("discard", root.id, request.request_id);
        return; // Dirty union is retained for the queued replacement.
      }
      await this.db.graph("activate", root.id, request.request_id, started.affected_scopes, started.all_scopes);
      for (const [file, seq] of root.dirty) if (seq <= request.change_seq) root.dirty.delete(file);
      if (root.fullAt <= request.change_seq) root.fullAt = 0;
      root.retries = 0;
      root.warnings = [...warnings.values()];
      const state = await this.db.graph("state", root.id);
      this.onStatus?.({ project_id: root.id, status: root.queued ? "queued" : "ready", revision: state.revision, warnings: root.warnings });
      for (const waiter of root.waiters) waiter.resolve();
      root.waiters = [];
    } catch (error) {
      await this.db.graph("discard", root.id, request.request_id);
      if (this.roots.get(root.id) !== root || root.paused) return;
      if (error instanceof WorkerCrashError && root.retries++ === 0) {
        root.queued = true; root.due = Date.now(); root.fullAt = root.seq;
      } else {
        await this.status(root, "error", (error as Error).message);
        for (const waiter of root.waiters) waiter.reject(error as Error);
        root.waiters = [];
      }
    } finally {
      if (this.roots.get(root.id) !== root) await this.db.graph("discard", root.id, request.request_id);
      this.running = null;
    }
  }
  // Baselines share the worker, but live indexing always gets the next turn.
  baseline(request: IndexRequest, event: (event: IndexEvent) => Promise<void>, signal: AbortSignal): Promise<void> {
    if (this.stopping || signal.aborted) return Promise.reject(new Error("Comparison cancelled."));
    return new Promise<void>((resolve, reject) => {
      const job: BaselineJob = { request, event, signal, resolve, reject, interrupted: false, retries: 0 };
      const abort = () => {
        if (this.baselineActive === job) this.worker.cancel(request.request_id);
        else { this.baselineJobs = this.baselineJobs.filter(item => item !== job); reject(new Error("Comparison cancelled.")); }
      };
      signal.addEventListener("abort", abort, { once: true });
      job.resolve = () => { signal.removeEventListener("abort", abort); resolve(); };
      job.reject = error => { signal.removeEventListener("abort", abort); reject(error); };
      this.baselineJobs.push(job);
      this.schedule();
    });
  }
  async pause(ids: string[]): Promise<void> {
    for (const id of ids) {
      const root = this.roots.get(id);
      if (root) { root.paused = true; root.seq++; }
    }
    if (this.running && ids.includes(this.running.root.id)) this.worker.cancel(this.running.request.request_id);
    if (this.baselineActive) {
      this.baselineActive.interrupted = true;
      this.worker.cancel(this.baselineActive.request.request_id);
    }
    await this.pumping;
  }
  resume(ids: string[]): void {
    for (const id of ids) {
      const root = this.roots.get(id);
      if (root) { root.paused = false; this.enqueue(id, undefined, true, true); }
    }
    this.schedule();
  }
  async dispose(): Promise<void> {
    this.stopping = true;
    for (const job of this.baselineJobs) job.reject(new Error("Application closing."));
    this.baselineJobs = [];
    if (this.timer) clearTimeout(this.timer);
    for (const root of this.roots.values()) {
      for (const waiter of root.waiters) waiter.reject(new Error("Application closing"));
      root.waiters = [];
    }
    this.roots.clear();
    await this.worker.close();
    await this.pumping;
  }
}
