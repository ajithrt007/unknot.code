import { promises as fs } from "node:fs";
import * as path from "node:path";
import { aiModel, aiRuntimes, aiStorageHeadroom, type AIAsset } from "./aiAssets";
import { downloadAsset, extractRuntime, fileHash, fileSize } from "./aiAssetTransfer";
import type { LocalLlmFiles } from "./localLlm";
import type { AISetupState } from "./types";

interface InstalledFile { name: string; bytes?: number; hash?: string; link?: string }
interface RuntimeReceipt { asset: string; executable: string; files: InstalledFile[] }
interface Inventory { executable?: string; model?: string; runtimeArchive: boolean; modelPartial: number; runtimePartial: number }
interface Options {
  activate: (files: LocalLlmFiles) => void;
  deactivate: () => void;
  stopRuntime: () => Promise<void>;
  fetcher?: typeof fetch;
  freeBytes?: (destination: string) => Promise<number>;
  runtime?: AIAsset;
  model?: AIAsset;
  platform?: string;
  headroom?: number;
}

export function formatStorage(bytes: number): string { return `${(bytes / 1024 ** 3).toFixed(2)} GiB`; }

/** Check the destination volume, including before the AI directory exists. */
export async function availableStorage(destination: string): Promise<number> {
  let directory = destination;
  while (true) {
    try {
      const stats = await fs.statfs(directory, { bigint: true });
      const bytes = Number(stats.bavail * stats.bsize);
      if (!Number.isFinite(bytes) || bytes < 0) throw new Error("Invalid disk-space result.");
      return bytes;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || directory === path.dirname(directory)) throw error;
      directory = path.dirname(directory);
    }
  }
}

function contained(root: string, name: string): string {
  const target = path.resolve(root, name), relative = path.relative(root, target);
  if (!name || path.isAbsolute(name) || relative === ".." || relative.startsWith(`..${path.sep}`)) throw new Error("Invalid AI installation path.");
  return target;
}

/** Owns downloads and their lifecycle. The renderer only receives snapshots. */
export class AISetup {
  onChange: ((state: AISetupState) => void) | undefined;
  private state: AISetupState = { revision: 0, enabled: false, status: "disabled", component: null,
    received_bytes: 0, total_bytes: null, installed_bytes: 0, required_free_bytes: 0, available_bytes: null, error: null };
  private root: string;
  private runtime: AIAsset | undefined;
  private model: AIAsset;
  private generation = 0;
  private initialized = false;
  private closed = false;
  private pending = 0;
  private mustClean = false;
  private controller: AbortController | null = null;
  private work: Promise<void> = Promise.resolve();

  constructor(userData: string, private options: Options) {
    this.root = path.join(userData, "ai");
    this.runtime = options.runtime ?? aiRuntimes[options.platform ?? `${process.platform}-${process.arch}`];
    this.model = options.model ?? aiModel;
    this.state.installed_bytes = this.model.installedBytes + (this.runtime?.installedBytes ?? 0);
  }

  snapshot(): AISetupState { return { ...this.state }; }
  private update(next: Partial<AISetupState>): void {
    this.state = { ...this.state, ...next, revision: this.state.revision + 1 };
    this.onChange?.(this.snapshot());
  }
  private async managedDirectory(): Promise<void> {
    try { if ((await fs.lstat(this.root)).isSymbolicLink()) throw new Error("The AI installation directory cannot be a symbolic link."); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    await fs.mkdir(this.root, { recursive: true });
  }
  private async installedRuntime(verify: boolean, signal: AbortSignal): Promise<string | undefined> {
    if (!this.runtime) return;
    const directory = path.join(this.root, "runtime");
    try {
      if ((await fs.lstat(directory)).isSymbolicLink()) return;
      const receipt = JSON.parse(await fs.readFile(path.join(directory, "installation.json"), "utf8")) as RuntimeReceipt;
      if (receipt.asset !== this.runtime.sha256 || !Array.isArray(receipt.files) || !receipt.files.length
        || !receipt.files.some(file => file.name === receipt.executable && file.hash)) return;
      for (const file of receipt.files) {
        signal.throwIfAborted();
        const target = contained(directory, file.name), stat = await fs.lstat(target);
        if (file.link !== undefined) { if (!stat.isSymbolicLink() || await fs.readlink(target) !== file.link) return; }
        else if (!stat.isFile() || stat.size !== file.bytes || verify && await fileHash(target, signal) !== file.hash) return;
      }
      const executable = contained(directory, receipt.executable);
      await fs.access(executable, process.platform === "win32" ? fs.constants.R_OK : fs.constants.X_OK);
      return executable;
    } catch (error) { signal.throwIfAborted(); return; }
  }
  private async matches(file: string, asset: AIAsset, verify: boolean, signal: AbortSignal): Promise<boolean> {
    if (await fileSize(file) !== asset.bytes) return false;
    return !verify || await fileHash(file, signal) === asset.sha256;
  }
  private async inspect(verify: boolean, signal: AbortSignal): Promise<Inventory> {
    const executable = await this.installedRuntime(verify, signal);
    const modelFile = path.join(this.root, this.model.name);
    const model = await this.matches(modelFile, this.model, verify, signal) ? modelFile : undefined;
    const runtimeArchive = !!this.runtime && await this.matches(path.join(this.root, this.runtime.name), this.runtime, verify, signal);
    return { executable, model, runtimeArchive,
      runtimePartial: this.runtime ? Math.min(this.runtime.bytes, await fileSize(path.join(this.root, this.runtime.name + ".part"))) : 0,
      modelPartial: Math.min(this.model.bytes, await fileSize(modelFile + ".part")) };
  }
  private required(inventory: Inventory): number {
    const model = inventory.model ? 0 : this.model.bytes - inventory.modelPartial;
    const runtime = inventory.executable ? 0 : (this.runtime?.installedBytes ?? 0)
      + (inventory.runtimeArchive ? 0 : (this.runtime?.bytes ?? 0) - inventory.runtimePartial);
    return !inventory.model || !inventory.executable ? model + runtime + (this.options.headroom ?? aiStorageHeadroom) : 0;
  }
  private async storage(inventory: Inventory, enforce: boolean): Promise<void> {
    const required = this.required(inventory);
    let available: number | null = null;
    try {
      available = await (this.options.freeBytes ?? availableStorage)(this.root);
      if (!Number.isFinite(available) || available < 0) available = null;
    } catch { /* Fail closed whenever installation needs space. */ }
    this.update({ required_free_bytes: required, available_bytes: available });
    if (!enforce || !required) return;
    if (available === null) throw new Error("Could not determine available disk space. No download was started. Retry after checking access to the installation drive.");
    if (available < required) throw new Error(`Not enough disk space. Setup needs ${formatStorage(required)} free; ${formatStorage(available)} is available. Free some space and retry.`);
  }

  async getState(): Promise<AISetupState> {
    if (!this.pending && !this.closed) {
      const generation = this.generation;
      try {
        const inventory = await this.inspect(false, new AbortController().signal);
        if (generation === this.generation && !this.pending) await this.storage(inventory, false);
      } catch { /* The active reconciliation reports setup/configuration errors. */ }
    }
    return this.snapshot();
  }
  setEnabled(enabled: boolean, retry = false): void {
    this.reconcile(enabled, retry);
  }
  clearFiles(): AISetupState {
    this.reconcile(false, true, true);
    return this.snapshot();
  }
  private reconcile(enabled: boolean, retry = false, clear = false): void {
    if (this.closed || this.initialized && this.state.enabled === enabled && !retry) return;
    this.initialized = true;
    if (clear) this.mustClean = true;
    const generation = ++this.generation;
    this.controller?.abort(new Error("AI setup was cancelled."));
    this.options.deactivate();
    this.update({ enabled, status: this.mustClean ? "removing" : enabled ? "checking" : "stopping", component: null, error: null, received_bytes: 0, total_bytes: null });
    this.pending++;
    this.work = this.work.then(async () => {
      // Explicit cleanup must finish before a queued enable can reuse the files.
      if (!enabled || this.mustClean) {
        await this.options.stopRuntime();
        if (this.mustClean) {
          await fs.rm(this.root, { recursive: true, force: true });
          this.mustClean = false;
        }
        if (!enabled && generation === this.generation && !this.closed) {
          await this.storage(await this.inspect(false, new AbortController().signal), false);
          this.update({ status: "disabled" });
        }
        if (!enabled) return;
      }
      if (generation !== this.generation || this.closed) return;
      const controller = new AbortController(); this.controller = controller;
      try { await this.install(controller.signal, generation); }
      finally { if (this.controller === controller) this.controller = null; }
    }).catch(error => {
      if (generation === this.generation && !this.closed) this.update({ status: "error", error: this.errorMessage(error), component: null });
    }).finally(() => { this.pending--; });
  }
  retry(): AISetupState { this.setEnabled(this.state.enabled, true); return this.snapshot(); }
  async settled(): Promise<AISetupState> { await this.work; return this.snapshot(); }

  private errorMessage(error: unknown): string {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOSPC") return "The installation drive ran out of space. Free some space and retry setup.";
    if (code === "EACCES" || code === "EPERM") return "Could not access or remove the AI files. Check folder permissions and retry.";
    return error instanceof Error ? error.message : "AI setup failed. Retry in Settings.";
  }
  private async install(signal: AbortSignal, generation: number): Promise<void> {
    this.update({ status: "checking" });
    await this.options.stopRuntime(); signal.throwIfAborted();
    await this.managedDirectory();
    // Extraction cannot be resumed; reclaim abandoned staging before sizing setup.
    await fs.rm(path.join(this.root, "runtime-staging"), { recursive: true, force: true });
    let inventory = await this.inspect(true, signal);
    if (!inventory.executable && !this.runtime) throw new Error("Local AI is not available for this platform.");
    await this.storage(inventory, true); signal.throwIfAborted();
    const checkSpace = async () => {
      signal.throwIfAborted();
      inventory.runtimePartial = this.runtime ? Math.min(this.runtime.bytes, await fileSize(path.join(this.root, this.runtime.name + ".part"))) : 0;
      inventory.modelPartial = Math.min(this.model.bytes, await fileSize(path.join(this.root, this.model.name + ".part")));
      await this.storage(inventory, true); signal.throwIfAborted();
    };
    const obtain = async (asset: AIAsset, component: "runtime" | "model") => {
      const target = path.join(this.root, asset.name), partial = target + ".part";
      this.update({ status: "downloading", component, total_bytes: asset.bytes, received_bytes: await fileSize(partial) });
      await checkSpace();
      await downloadAsset(asset, partial, signal, this.options.fetcher ?? fetch, received => {
        if (!signal.aborted) this.update({ received_bytes: received });
      }, checkSpace);
      signal.throwIfAborted(); this.update({ status: "verifying" });
      signal.throwIfAborted();
      if (await fileHash(partial, signal) !== asset.sha256) {
        await fs.rm(partial, { force: true });
        throw new Error(`The downloaded ${component} failed its checksum check. Retry to download it again.`);
      }
      signal.throwIfAborted(); await fs.rename(partial, target);
      return target;
    };
    if (!inventory.executable) {
      const runtime = this.runtime!;
      const archive = inventory.runtimeArchive ? path.join(this.root, runtime.name) : await obtain(runtime, "runtime");
      inventory.runtimeArchive = true;
      await fs.rm(path.join(this.root, "runtime-staging"), { recursive: true, force: true });
      await checkSpace(); this.update({ status: "extracting", component: "runtime", received_bytes: 0, total_bytes: null });
      signal.throwIfAborted();
      const staging = path.join(this.root, "runtime-staging"); await fs.mkdir(staging);
      try {
        const executable = await extractRuntime(runtime, archive, staging, signal);
        const files: InstalledFile[] = [];
        const record = async (folder: string): Promise<void> => {
          for (const item of await fs.readdir(folder, { withFileTypes: true })) {
            signal.throwIfAborted(); const file = path.join(folder, item.name), name = path.relative(staging, file);
            if (item.isDirectory()) await record(file);
            else if (item.isSymbolicLink()) files.push({ name, link: await fs.readlink(file) });
            else files.push({ name, bytes: await fileSize(file), hash: await fileHash(file, signal) });
          }
        };
        await record(staging);
        const receipt: RuntimeReceipt = { asset: runtime.sha256, executable: path.relative(staging, executable), files };
        await fs.writeFile(path.join(staging, "installation.json"), JSON.stringify(receipt)); signal.throwIfAborted();
        await fs.rm(path.join(this.root, "runtime"), { recursive: true, force: true });
        await fs.rename(staging, path.join(this.root, "runtime"));
        inventory.executable = contained(path.join(this.root, "runtime"), receipt.executable);
        await fs.rm(archive, { force: true });
      } finally { await fs.rm(staging, { recursive: true, force: true }); }
    }
    if (!inventory.model) inventory.model = await obtain(this.model, "model");
    signal.throwIfAborted();
    await this.storage(inventory, false); signal.throwIfAborted();
    if (generation !== this.generation || this.closed) return;
    this.options.activate({ executable: inventory.executable!, model: inventory.model });
    this.update({ status: "ready", component: null, error: null, received_bytes: 0, total_bytes: null, required_free_bytes: 0 });
  }
  async close(): Promise<void> {
    this.closed = true; this.generation++;
    this.controller?.abort(new Error("Application is closing.")); this.options.deactivate();
    await this.work;
    await this.options.stopRuntime();
  }
}
