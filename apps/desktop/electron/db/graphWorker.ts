import { parentPort, workerData } from "node:worker_threads";
import { ProjectStore } from "../store";
import { GraphStore } from "./graphStore";
import { DiffStore } from "./diffStore";

const registry = new ProjectStore(workerData.userDataDir);
const graph = new GraphStore(registry.sqlite);
graph.cleanup();
const diff = new DiffStore(registry.sqlite, graph);
parentPort!.on("message", ({ id, target, method, args }) => {
  try {
    const object = target === "registry" ? registry : target === "diff" ? diff : graph;
    const result = (object as unknown as Record<string, (...args: unknown[]) => unknown>)[method](...args);
    parentPort!.postMessage({ id, result });
  } catch (error) {
    parentPort!.postMessage({ id, error: (error as Error).message });
  }
});
parentPort!.postMessage({ ready: true });
