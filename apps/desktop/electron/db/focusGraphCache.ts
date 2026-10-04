import type { MethodGraph } from "../types";

export class FocusGraphCache {
  private entries = new Map<string, { project: string; graph: MethodGraph }>();

  constructor(private capacity = 50) {
    if (!Number.isSafeInteger(capacity) || capacity < 0) throw new Error("Invalid focus cache capacity");
  }

  get(project: string, revision: string, id: string): MethodGraph | undefined {
    const key = JSON.stringify([project, revision, id]);
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.graph;
  }

  set(project: string, revision: string, id: string, graph: MethodGraph): void {
    if (!this.capacity) return;
    const key = JSON.stringify([project, revision, id]);
    this.entries.delete(key);
    this.entries.set(key, { project, graph });
    if (this.entries.size > this.capacity) this.entries.delete(this.entries.keys().next().value!);
  }

  clear(project?: string): void {
    if (project === undefined) { this.entries.clear(); return; }
    for (const [key, entry] of this.entries) if (entry.project === project) this.entries.delete(key);
  }
}
