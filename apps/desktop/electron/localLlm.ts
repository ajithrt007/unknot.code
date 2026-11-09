import { spawn, type ChildProcess } from "node:child_process";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { createServer } from "node:net";
import { createHash, randomUUID } from "node:crypto";
import { ExplanationError, explanationMessages, parseExplanation, type ExplanationContext } from "./explanationContext";
import type { ExplanationResult, ExplanationStatus } from "./types";

interface Task {
  key: string;
  requestId: string;
  priority: number;
  controller: AbortController;
  prepare: () => Promise<ExplanationContext>;
  verify: () => Promise<void>;
  resolve: (result: ExplanationResult) => void;
  failure?: ExplanationError;
}
export interface LocalLlmFiles {
  executable: string;
  model: string;
}
interface Options extends Partial<LocalLlmFiles> {
  argsPrefix?: string[];
  startupMs?: number;
  generationMs?: number;
  shutdownMs?: number;
}

// Equivalent to { lines: [non-empty string, non-empty string] }, with
// no other properties or decoded control characters. Native GBNF avoids
// release-dependent JSON-schema conversion and chat-template handling.
const explanationGrammar = String.raw`
root ::= "{" ws "\"lines\"" ws ":" ws "[" ws sentence ws "," ws sentence ws "]" ws "}" ws
sentence ::= "\"" character{1,600} "\""
character ::= [^"\\\x00-\x1f] | "\\" ["\\/]
ws ::= [ \t\n\r]*
`;

async function availablePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

/** Cancellation also settles preparation/startup work that cannot itself be aborted. */
async function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw signal.reason;
  let abort!: () => void;
  const cancelled = new Promise<never>((_resolve, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  try { return await Promise.race([work, cancelled]); }
  finally { signal.removeEventListener("abort", abort); }
}

export class LocalLlm {
  private executable: string | undefined;
  private model: string | undefined;
  private child: ChildProcess | null = null;
  private starting: Promise<void> | null = null;
  private startupController: AbortController | null = null;
  private stopping = false;
  private enabled = false;
  private endpoint = "";
  private apiKey = "";
  private queue: Task[] = [];
  private active: Task | null = null;
  private tasks = new Map<string, Task>();
  private cache = new Map<string, [string, string]>();
  private closePromise: Promise<void> | null = null;
  private unloading: Promise<void> | null = null;
  private idleWaiters = new Set<() => void>();

  constructor(private options: Options = {}) {
    this.executable = options.executable;
    this.model = options.model;
  }

  configure(config: LocalLlmFiles): void {
    if (this.child || this.starting || this.unloading || this.stopping) throw new Error("Stop the local model before changing its files.");
    this.executable = config.executable;
    this.model = config.model;
    this.cache.clear();
  }

  /** Reusable shutdown, required before deleting app-managed files on Windows. */
  unload(): Promise<void> {
    if (this.unloading) return this.unloading;
    this.setEnabled(false);
    this.startupController?.abort(new ExplanationError("disabled", "AI features are turned off in Settings."));
    const active = this.active;
    this.unloading = (async () => {
      const child = this.child; this.child = null;
      if (child) await this.terminate(child);
      await this.starting?.catch(() => undefined);
      if (active && this.active === active) await new Promise<void>(resolve => this.idleWaiters.add(resolve));
      this.cache.clear();
    })().finally(() => { this.unloading = null; });
    return this.unloading;
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (enabled) return;
    // Block requests immediately; AISetup awaits unload before removing files.
    for (const task of [...this.tasks.values()]) {
      task.failure = new ExplanationError("disabled", "AI features are turned off in Settings.");
      task.controller.abort(task.failure);
      if (task !== this.active) {
        this.queue = this.queue.filter(candidate => candidate !== task);
        this.finish(task, { request_id: task.requestId, error: { code: "disabled", message: task.failure.message } });
      }
    }
  }

  async status(): Promise<ExplanationStatus> {
    if (!this.enabled) return { enabled: false, error: null };
    try { await this.validateConfig(); return { enabled: true, error: null }; }
    catch (error) { return { enabled: true, error: error instanceof Error ? error.message : String(error) }; }
  }

  private async validateConfig(): Promise<void> {
    for (const [name, value] of [["runtime", this.executable], ["model", this.model]] as const) {
      const message = `The local AI ${name} is unavailable. Retry setup in Settings.`;
      if (!value || !path.isAbsolute(value)) throw new ExplanationError("setup", message);
      try {
        if (!(await fs.stat(value)).isFile()) throw new Error();
        await fs.access(value, name === "runtime" && process.platform !== "win32" ? fs.constants.X_OK : fs.constants.R_OK);
      } catch { throw new ExplanationError("setup", message); }
    }
  }

  explain(owner: number, requestId: string, selection: boolean, prepare: Task["prepare"], verify: Task["verify"]): Promise<ExplanationResult> {
    const key = `${owner}:${requestId}`;
    if (!this.enabled) return Promise.resolve({ request_id: requestId, error: { code: "disabled", message: "AI features are turned off in Settings." } });
    if (this.stopping || this.tasks.has(key)) return Promise.resolve({ request_id: requestId, error: { code: "runtime", message: "Explanation request is unavailable." } });
    return new Promise(resolve => {
      const task: Task = { key, requestId, priority: selection ? 0 : 1, controller: new AbortController(), prepare, verify, resolve };
      this.tasks.set(key, task);
      this.queue.push(task);
      this.queue.sort((a, b) => a.priority - b.priority);
      void this.pump();
    });
  }

  cancel(owner: number, requestId: string): void {
    const task = this.tasks.get(`${owner}:${requestId}`);
    if (!task) return;
    task.failure = new ExplanationError("cancelled", "Explanation cancelled.");
    task.controller.abort(task.failure);
    if (task !== this.active) {
      this.queue = this.queue.filter(candidate => candidate !== task);
      this.finish(task, { request_id: task.requestId, error: { code: "cancelled", message: task.failure.message } });
    }
  }

  cancelOwner(owner: number): void {
    for (const task of this.tasks.values()) if (task.key.startsWith(`${owner}:`)) this.cancel(owner, task.requestId);
  }

  private finish(task: Task, result: ExplanationResult): void {
    this.tasks.delete(task.key);
    task.resolve(result);
  }

  private async pump(): Promise<void> {
    if (this.active || this.stopping) return;
    const task = this.queue.shift();
    if (!task) return;
    this.active = task;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const signal = task.controller.signal;
      await abortable(this.start(), signal);
      timer = setTimeout(() => {
        task.failure = new ExplanationError("timeout", "Local explanation timed out. Select the code again to retry.");
        task.controller.abort(task.failure);
      }, this.options.generationMs ?? 30000);
      const context = await abortable(task.prepare(), signal);
      const messages = explanationMessages(context);
      const cacheKey = createHash("sha256").update(JSON.stringify({ model: this.model, version: 1, messages })).digest("hex");
      let lines = this.cache.get(cacheKey);
      if (!lines) {
        const formatted = await this.post("/apply-template", { messages }, signal) as { prompt: string };
        if (typeof formatted.prompt !== "string") throw new Error("Invalid template response");
        const tokens = await this.post("/tokenize", { content: formatted.prompt, add_special: true, parse_special: true }, signal) as { tokens: unknown[] };
        if (!Array.isArray(tokens.tokens)) throw new Error("Invalid tokenizer response");
        if (tokens.tokens.length > 8192 - 256 - 128) throw new ExplanationError("context_too_large", "Context too large for local explanation (8K token limit).");
        // Send the exact preflighted prompt to the native completion endpoint.
        // The grammar is enforced directly by the sampler.
        const response = await this.post("/completion", {
          prompt: formatted.prompt, temperature: 0, n_predict: 256, stream: false, grammar: explanationGrammar,
        }, signal) as { content: string; stop_type?: string; stopped_limit?: boolean; truncated?: boolean };
        if (response.truncated) throw new ExplanationError("context_too_large", "Context too large for local explanation (8K token limit).");
        if (response.stop_type === "limit" || response.stopped_limit) throw new ExplanationError("invalid_output", "The local explanation was incomplete. Select the code again to retry.");
        lines = parseExplanation(response.content);
      }
      await abortable(task.verify(), signal);
      this.cache.delete(cacheKey);
      this.cache.set(cacheKey, lines);
      while (this.cache.size > 100) this.cache.delete(this.cache.keys().next().value!);
      this.finish(task, { request_id: task.requestId, lines });
    } catch (error) {
      const failure = task.failure ?? (error instanceof ExplanationError ? error : new ExplanationError("runtime", "Local explanation failed. Retry setup in Settings, then select the code again."));
      this.finish(task, { request_id: task.requestId, error: { code: failure.code, message: failure.message } });
    } finally {
      clearTimeout(timer);
      this.active = null;
      for (const resolve of this.idleWaiters) resolve();
      this.idleWaiters.clear();
      void this.pump();
    }
  }

  private async post(route: string, body: unknown, signal: AbortSignal): Promise<unknown> {
    let response: Response;
    try {
      response = await fetch(this.endpoint + route, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.apiKey}` }, body: JSON.stringify(body), signal });
    } catch (error) {
      if (!signal.aborted && this.child) {
        const child = this.child; this.child = null;
        const failure = new ExplanationError("runtime", "Local model process exited. Select the code again to restart it.");
        for (const task of this.queue.splice(0)) this.finish(task, { request_id: task.requestId, error: { code: failure.code, message: failure.message } });
        await this.terminate(child);
      }
      throw error;
    }
    if (!response.ok) throw new Error(`Local server HTTP ${response.status}`);
    return response.json();
  }

  private async start(): Promise<void> {
    if (this.unloading) await this.unloading;
    if (this.starting) return this.starting;
    if (this.child) return;
    if (this.stopping || !this.enabled) throw new ExplanationError("cancelled", "Local model startup was cancelled.");
    this.starting = this.launch();
    try { await this.starting; } finally { this.starting = null; }
  }

  private async launch(): Promise<void> {
    await this.validateConfig();
    const port = await availablePort();
    if (this.stopping || !this.enabled) throw new ExplanationError("cancelled", "Local model startup was cancelled.");
    this.cache.clear(); // A restarted process may load replaced model weights.
    this.endpoint = `http://127.0.0.1:${port}`;
    this.apiKey = randomUUID();
    // Do not inherit llama.cpp flags that could override the app's resource limits.
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("LLAMA_")));
    const child = spawn(this.executable!, [...(this.options.argsPrefix ?? []), "-m", this.model!, "--host", "127.0.0.1", "--port", String(port), "--api-key", this.apiKey,
      "--ctx-size", "8192", "--parallel", "1", "--n-gpu-layers", process.platform === "darwin" && process.arch === "arm64" ? "99" : "0",
      "--no-context-shift"], { env, windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
    this.child = child;
    child.stderr?.resume(); // Drain diagnostics without logging source or prompts.
    const controller = new AbortController();
    this.startupController = controller;
    const timer = setTimeout(() => controller.abort(new ExplanationError("timeout", "Local model did not become ready within 60 seconds.")), this.options.startupMs ?? 60000);
    const failed = () => {
      if (this.child !== child) return;
      this.child = null;
      const error = new ExplanationError("runtime", "Local model process exited. Select the code again to restart it.");
      controller.abort(error);
      if (this.active) { this.active.failure = error; this.active.controller.abort(error); }
      for (const task of this.queue.splice(0)) this.finish(task, { request_id: task.requestId, error: { code: error.code, message: error.message } });
    };
    child.once("error", failed);
    child.once("exit", failed);
    try {
      while (!controller.signal.aborted) {
        try {
          const response = await fetch(this.endpoint + "/health", { headers: { Authorization: `Bearer ${this.apiKey}` }, signal: controller.signal });
          if (response.ok) return;
        } catch { if (controller.signal.aborted) throw controller.signal.reason; }
        await abortable(new Promise(resolve => setTimeout(resolve, 100)), controller.signal);
      }
      throw controller.signal.reason;
    } catch (error) {
      if (this.child === child) { this.child = null; await this.terminate(child); }
      throw error;
    } finally {
      clearTimeout(timer);
      if (this.startupController === controller) this.startupController = null;
    }
  }

  private async terminate(child: ChildProcess): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null || !child.pid) return;
    await new Promise<void>(resolve => {
      const timer = setTimeout(() => { child.kill("SIGKILL"); }, this.options.shutdownMs ?? 5000);
      child.once("exit", () => { clearTimeout(timer); resolve(); });
      child.kill("SIGTERM");
    });
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.stopping = true;
    this.startupController?.abort(new ExplanationError("cancelled", "Application is closing."));
    for (const task of [...this.tasks.values()]) {
      const owner = Number(task.key.slice(0, task.key.indexOf(":")));
      this.cancel(owner, task.requestId);
    }
    this.closePromise = (async () => {
      const child = this.child;
      this.child = null;
      if (child) await this.terminate(child);
      await this.unloading;
      await this.starting?.catch(() => undefined);
      this.cache.clear();
    })();
    return this.closePromise;
  }
}
