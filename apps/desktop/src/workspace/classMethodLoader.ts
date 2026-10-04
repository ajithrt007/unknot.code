import type { MethodNode } from "../domain/method";

// One loader per project revision. Collapsing removes queued work, while
// completed/in-flight declarations remain cached until the revision changes.
export class ClassMethodLoader {
  private expanded = new Set<string>();
  private cached = new Set<string>();
  private inFlight = new Set<string>();
  private failed = new Set<string>();
  private queue: string[] = [];
  private next = 0;
  private disposed = false;

  constructor(
    private load: (id: string) => Promise<MethodNode[]>,
    private onLoaded: (id: string, methods: MethodNode[]) => void,
    private onError: (id: string, error: unknown) => void,
  ) {}

  setExpanded(ids: Set<string>): void {
    for (const id of ids) if (!this.expanded.has(id)) this.failed.delete(id);
    this.expanded = new Set(ids);
    this.queue = [...ids].filter(id => !this.cached.has(id) && !this.inFlight.has(id) && !this.failed.has(id));
    this.next = 0;
    this.pump();
  }

  dispose(): void { this.disposed = true; }

  private pump(): void {
    if (this.disposed) return;
    while (this.next < this.queue.length && this.inFlight.size < 4) {
      const id = this.queue[this.next++];
      this.inFlight.add(id);
      void Promise.resolve().then(() => this.disposed ? [] : this.load(id)).then(methods => {
        if (this.disposed) return;
        this.cached.add(id);
        this.onLoaded(id, methods);
      }).catch(error => {
        if (this.disposed) return;
        this.failed.add(id);
        this.onError(id, error);
      }).finally(() => {
        this.inFlight.delete(id);
        this.pump();
      });
    }
  }
}
