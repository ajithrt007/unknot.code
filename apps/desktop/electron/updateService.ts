import type { AppUpdater } from "electron-updater";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { parseEnv } from "node:util";
import type { AppUpdateState } from "./types";

export const releaseRepository = { owner: "ajithrt007", repo: "unknot.code" };
export const windowsUpdateUrl = "https://unknotcode.com/downloads/windows/x64/";
type Driver = Pick<AppUpdater, "on" | "removeListener" | "setFeedURL" | "checkForUpdates" | "downloadUpdate" | "autoDownload" | "autoInstallOnAppQuit" | "allowPrerelease" | "allowDowngrade" | "logger">;
type UpdateEvent = Parameters<AppUpdater["on"]>[0];
interface Options {
  version: string;
  packaged: boolean;
  platform?: string;
  arch?: string;
  appImage?: boolean;
  portable?: boolean;
  token?: string;
  configError?: string;
}

export async function updateConfig(userData: string, packaged: boolean,
  environment: NodeJS.ProcessEnv = process.env): Promise<{ token?: string; configError?: string }> {
  if (!packaged) return {};
  if (environment.UNKNOT_CODE_UPDATE_TOKEN !== undefined) return { token: environment.UNKNOT_CODE_UPDATE_TOKEN };
  try {
    const file = path.join(userData, ".env.local");
    return { token: parseEnv(await fs.readFile(file, "utf8")).UNKNOT_CODE_UPDATE_TOKEN };
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? {} : { configError: "Could not read update configuration." };
  }
}

export class UpdateService {
  private state: AppUpdateState;
  private checking: Promise<AppUpdateState> | null = null;
  private downloading: Promise<AppUpdateState> | null = null;
  private listeners: { event: UpdateEvent; callback: (...args: any[]) => void }[] = [];
  private timers: ReturnType<typeof setTimeout>[] = [];
  private lastCheck = 0;
  private token: string | undefined;
  private supported: boolean;
  private publicFeed: boolean;
  onChange: ((state: AppUpdateState) => void) | null = null;

  constructor(private driver: Driver, private options: Options, private install: () => Promise<void>) {
    this.token = options.token?.trim() || undefined;
    const platform = options.platform ?? process.platform;
    this.publicFeed = platform === "win32" && (options.arch ?? process.arch) === "x64";
    this.supported = options.packaged && !options.portable && (platform !== "linux" || options.appImage === true);
    this.state = { status: this.supported ? "idle" : "disabled", app_version: options.version };
    if (!this.supported) {
      this.state.message = !options.packaged ? "Automatic updates are available in installed builds."
        : "Use the Windows installer or Linux AppImage for automatic updates; this package updates manually.";
      return;
    }
    if (!this.publicFeed && (options.configError || !this.token)) {
      this.state = { ...this.state, status: "error", error: options.configError ?? "Private updates require UNKNOT_CODE_UPDATE_TOKEN with read access to this GitHub repository." };
      return;
    }
    driver.logger = null; // Do not log private request URLs or authentication.
    driver.autoDownload = true;
    driver.autoInstallOnAppQuit = false; // Install only after the explicit Restart action.
    driver.allowPrerelease = false;
    driver.allowDowngrade = false;
    driver.setFeedURL(this.publicFeed ? { provider: "generic", url: windowsUpdateUrl }
      : { provider: "github", ...releaseRepository, private: true, token: this.token });
    this.listen("checking-for-update", () => this.set({ status: "checking" }));
    this.listen("update-not-available", () => this.set({ status: "up-to-date" }));
    this.listen("update-available", info => this.set({ status: "available", version: info.version, notes: this.notes(info.releaseNotes) }));
    this.listen("download-progress", progress => this.set({ status: "downloading", version: this.state.version,
      notes: this.state.notes, progress: Math.max(0, Math.min(100, Math.round(progress.percent))) }));
    this.listen("update-downloaded", info => this.set({ status: "downloaded", version: info.version, notes: this.notes(info.releaseNotes), progress: 100 }));
    this.listen("error", error => this.fail(error));
  }

  private listen(event: UpdateEvent, callback: (...args: any[]) => void): void {
    this.listeners.push({ event, callback });
    this.driver.on(event, callback);
  }
  private notes(value: unknown): string | undefined {
    if (typeof value === "string") return value;
    if (Array.isArray(value)) return value.filter(item => typeof item?.note === "string").map(item => item.note).join("\n\n");
    return undefined;
  }
  private set(next: Omit<AppUpdateState, "app_version">): void {
    this.state = { ...next, app_version: this.options.version };
    this.onChange?.(this.get());
  }
  private fail(error: unknown): void {
    let message = error instanceof Error ? error.message : "Update failed. Check your network and repository read-access token.";
    if (this.token) message = message.split(this.token).join("[redacted]");
    this.set({ status: "error", error: message });
  }
  get(): AppUpdateState { return { ...this.state }; }

  start(): void {
    if (!this.supported || (!this.publicFeed && (!this.token || this.options.configError)) || this.timers.length) return;
    const startup = setTimeout(() => { void this.check(false); }, 5000);
    const periodic = setInterval(() => { void this.check(false); }, 6 * 60 * 60 * 1000);
    startup.unref(); periodic.unref();
    this.timers.push(startup, periodic);
  }
  async check(manual = true): Promise<AppUpdateState> {
    if (!this.supported || (!this.publicFeed && (!this.token || this.options.configError))) return this.get();
    if (["available", "downloading", "downloaded"].includes(this.state.status)) return this.get();
    if (this.checking) return this.checking;
    if (!manual && Date.now() - this.lastCheck < 30 * 60 * 1000) return this.get();
    this.lastCheck = Date.now();
    this.checking = (async () => {
      try {
        const result = await this.driver.checkForUpdates();
        void result?.downloadPromise?.catch(error => this.fail(error));
      } catch (error) { this.fail(error); }
      return this.get();
    })();
    try { return await this.checking; } finally { this.checking = null; }
  }
  async download(): Promise<AppUpdateState> {
    if (this.downloading) return this.downloading;
    if (this.state.status !== "available") return this.get();
    this.set({ status: "downloading", version: this.state.version, notes: this.state.notes, progress: 0 });
    this.downloading = (async () => {
      try { await this.driver.downloadUpdate(); } catch (error) { this.fail(error); }
      return this.get();
    })();
    try { return await this.downloading; } finally { this.downloading = null; }
  }
  async restart(): Promise<void> {
    if (this.state.status !== "downloaded") throw new Error("Download an update before restarting to install it.");
    await this.install();
  }
  dispose(): void {
    for (const timer of this.timers) clearInterval(timer);
    this.timers = [];
    for (const listener of this.listeners) this.driver.removeListener(listener.event, listener.callback);
    this.listeners = [];
    this.onChange = null;
  }
}
