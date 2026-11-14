import { Worker } from "node:worker_threads";
import * as path from "node:path";
import type { ProjectStore } from "../store";
import type { GraphStore } from "./graphStore";
import type { DiffStore } from "./diffStore";

type Methods<T> = { [K in keyof T]: T[K] extends (...args: never[]) => unknown ? K : never }[keyof T];
export class GraphDatabase {
  private worker: Worker;
  private nextId = 0;
  private failure: Error | null = null;
  private pending = new Map<number, { resolve: (value: never) => void; reject: (error: Error) => void }>();
  readonly ready: Promise<void>;
  constructor(userDataDir: string) {
    this.worker = new Worker(path.join(__dirname, "graphWorker.js"), { workerData: { userDataDir } });
    this.ready = new Promise((resolve, reject) => {
      this.worker.on("message", message => {
        if (message.ready) { resolve(); return; }
        const call = this.pending.get(message.id);
        if (!call) return;
        this.pending.delete(message.id);
        if (message.error) call.reject(new Error(message.error)); else call.resolve(message.result as never);
      });
      const fail = (error: Error) => {
        this.failure = error;
        reject(error);
        for (const call of this.pending.values()) call.reject(error);
        this.pending.clear();
      };
      this.worker.on("error", fail);
      this.worker.on("exit", code => fail(new Error(`Graph database worker exited (${code})`)));
    });
  }
  private async call(target: string, method: string, args: unknown[]): Promise<never> {
    await this.ready;
    if (this.failure) throw this.failure;
    return new Promise((resolve, reject) => {
      const id = ++this.nextId;
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ id, target, method, args });
    });
  }
  registry<K extends Methods<ProjectStore>>(method: K, ...args: Parameters<Extract<ProjectStore[K], (...args: never[]) => unknown>>): Promise<ReturnType<Extract<ProjectStore[K], (...args: never[]) => unknown>>> {
    return this.call("registry", method, args);
  }
  graph<K extends Methods<GraphStore>>(method: K, ...args: Parameters<Extract<GraphStore[K], (...args: never[]) => unknown>>): Promise<ReturnType<Extract<GraphStore[K], (...args: never[]) => unknown>>> {
    return this.call("graph", method, args);
  }
  diff<K extends Methods<DiffStore>>(method: K, ...args: Parameters<Extract<DiffStore[K], (...args: never[]) => unknown>>): Promise<ReturnType<Extract<DiffStore[K], (...args: never[]) => unknown>>> {
    return this.call("diff", method, args);
  }
  async close(): Promise<void> {
    await this.registry("close");
    await this.worker.terminate();
  }
}
