import { parentPort, workerData } from "node:worker_threads";
import { ProjectStore } from "../store";
import { GraphStore } from "./graphStore";

const registry = new ProjectStore(workerData.userDataDir);
const graph = new GraphStore(registry.sqlite);
graph.cleanup();
parentPort!.on("message", ({ id, target, method, args }) => {
  try {
    const object = target === "registry" ? registry : graph;
    const result = (object as unknown as Record<string, (...args: unknown[]) => unknown>)[method](...args);
    parentPort!.postMessage({ id, result });
  } catch (error) {
    parentPort!.postMessage({ id, error: (error as Error).message });
  }
});
parentPort!.postMessage({ ready: true });
