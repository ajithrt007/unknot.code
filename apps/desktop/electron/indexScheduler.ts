import { randomUUID } from "node:crypto";
import { RoslynWorker, WorkerCrashError } from "./bridge";
import { GraphDatabase } from "./db/graphDatabase";
import type { IndexEvent, IndexRequest } from "./workerProtocol";

interface Root {
  id: string; path: string; seq: number; dirty: Map<string, number>; fullAt: number;
  queued: boolean; enqueuedAt: number; due: number; retries: number;
  waiters: { resolve: () => void; reject: (error: Error) => void }[];
}
export interface IndexStatus { project_id: string; status: string; error?: string; revision?: string }
export class IndexScheduler {
  private roots = new Map<string, Root>();
  private running: { root: Root; request: IndexRequest } | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private pumping: Promise<void> | null = null;
  private stopping = false;
  private activeId: string | null = null;
  onStatus: ((status: IndexStatus) => void) | null = null;
  onEvent: ((event: IndexEvent) => Promise<void>) | null = null;
  constructor(private db: GraphDatabase, private worker: RoslynWorker) {}
  open(id: string, path: string): void {
    if (this.roots.has(id)) return;
    this.roots.set(id, { id, path, seq: 0, dirty: new Map(), fullAt: 0, queued: false, enqueuedAt: 0, due: 0, retries: 0, waiters: [] });
  }
  has(id: string): boolean { return this.roots.has(id); }
  setActive(id: string | null): void { this.activeId = id; }
  enqueue(id: string, changedPath?: string, full = false, immediate = false): void {
    const root = this.roots.get(id);
    if (!root || this.stopping) return;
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
    const pending = [...this.roots.values()].filter(r => r.queued);
    if (!pending.length) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.pumping = this.pump().catch(error => console.error("Index scheduler:", error)).finally(() => { this.pumping = null; this.schedule(); });
    }, Math.max(0, Math.min(...pending.map(r => r.due)) - Date.now()));
  }
  private async pump(): Promise<void> {
    const now = Date.now();
    const pending = [...this.roots.values()].filter(r => r.queued && r.due <= now);
    // Aged roots take precedence, so active-tab priority cannot starve others.
    pending.sort((a, b) => Number(b.enqueuedAt < now - 5000) - Number(a.enqueuedAt < now - 5000)
      || Number(b.id === this.activeId) - Number(a.id === this.activeId) || a.enqueuedAt - b.enqueuedAt);
    const root = pending[0];
    if (!root) return;
    root.queued = false;
    const request: IndexRequest = { version: 1, type: "index", request_id: randomUUID(), project_id: root.id,
      root_path: root.path, full_index: root.fullAt > 0, changed_paths: [...root.dirty.keys()], change_seq: root.seq };
    this.running = { root, request };
    let started: Extract<IndexEvent, { type: "index_started" }> | undefined;
    let completed = false;
    try {
      await this.status(root, "indexing");
      await this.worker.index(request, async event => {
        if (this.roots.get(root.id) !== root) return;
        if (event.type === "index_started") {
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
      if (this.roots.get(root.id) !== root) return;
      if (!completed || !started) throw new Error("Analyzer ended without completion");
      if (root.seq !== request.change_seq) {
        await this.db.graph("discard", root.id, request.request_id);
        return; // Dirty union is retained for the queued replacement.
      }
      await this.db.graph("activate", root.id, request.request_id, started.affected_scopes, started.all_scopes);
      for (const [file, seq] of root.dirty) if (seq <= request.change_seq) root.dirty.delete(file);
      if (root.fullAt <= request.change_seq) root.fullAt = 0;
      root.retries = 0;
      const state = await this.db.graph("state", root.id);
      this.onStatus?.({ project_id: root.id, status: root.queued ? "queued" : "ready", revision: state.revision });
      for (const waiter of root.waiters) waiter.resolve();
      root.waiters = [];
    } catch (error) {
      await this.db.graph("discard", root.id, request.request_id);
      if (this.roots.get(root.id) !== root) return;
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
  async dispose(): Promise<void> {
    this.stopping = true;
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
