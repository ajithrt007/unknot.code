import { app, BrowserWindow, net } from "electron";
import * as path from "node:path";
import { registerIpc } from "./ipc";
import { GraphService } from "./graphService";
import { LocalLlm } from "./localLlm";
import { AISetup } from "./aiSetup";
import { AppSettingsStore } from "./appSettings";
import { autoUpdater } from "electron-updater";
import { UpdateService, updateConfig } from "./updateService";

export type LlmService = Pick<LocalLlm, "configure" | "setEnabled" | "unload" | "close" | "status" | "explain" | "cancel" | "cancelOwner">;
export type AISetupService = Pick<AISetup, "onChange" | "snapshot" | "getState" | "retry" | "clearFiles" | "setEnabled" | "close">;
export interface ApplicationOptions {
  showWindow?: boolean;
  createLlm?: () => LlmService;
  createAISetup?: (userData: string, llm: LlmService) => AISetupService;
  createUpdates?: (install: () => Promise<void>) => UpdateService;
  onReady?: (services: { graph: GraphService; settings: AppSettingsStore; llm: LlmService; ai: AISetupService; updates: UpdateService }) => void;
  onEvent?: (name: string, value: unknown) => void;
}

/** Production and UI tests share the same window, IPC and shutdown lifecycle. */
export function startApplication(options: ApplicationOptions = {}): void {
  app.setName("UnKnot Code");

  let mainWindow: BrowserWindow | null = null;
  const isDev = process.argv.includes("--dev");
  const service = new GraphService();
  let llm: LlmService | null = null;
  let aiSetup: AISetupService;
  let ipcRegistered = false;
  let settings: AppSettingsStore;
  let updates: UpdateService;

  function resourceDirs(): string[] {
    if (!app.isPackaged) {
      return [path.join(app.getAppPath(), "resources")];
    }
    // `process.resourcesPath` in the packaged app already contains
    // extraResources at its root (`.../resources/csharp-analyzer`).
    const resourcesPath = (process as unknown as { resourcesPath?: string })
      .resourcesPath;
    return resourcesPath ? [resourcesPath] : [];
  }

  function createWindow(): void {
    const icon = path.join(app.getAppPath(), app.isPackaged ? "dist/renderer/icon.png" : "public/icon.png");
    if (process.platform === "darwin") app.dock?.setIcon(icon);
    mainWindow = new BrowserWindow({
      show: options.showWindow !== false,
      width: 1280,
      height: 800,
      minWidth: 800,
      minHeight: 600,
      title: "UnKnot Code",
      icon,
      webPreferences: {
        preload: path.join(__dirname, "preload.js"),
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: options.showWindow !== false,
      },
    });

    service.onRepositoryStatus = status => { options.onEvent?.("repository-status", status); mainWindow?.webContents.send("repository-status", status); };
    service.onDiffStatus = status => { options.onEvent?.("diff-status", status); mainWindow?.webContents.send("diff-status", status); };
    service.onIndexStatus = (status) => {
      options.onEvent?.("project-index-status", status);
      mainWindow?.webContents.send("project-index-status", status);
    };

    if (!ipcRegistered) {
      registerIpc(mainWindow, service, llm!, settings, updates, aiSetup);
      ipcRegistered = true;
    }

    if (isDev) {
      void mainWindow.loadURL("http://localhost:5173");
      mainWindow.webContents.openDevTools({ mode: "detach" });
    } else {
      void mainWindow.loadFile(
        path.join(app.getAppPath(), "dist", "renderer", "index.html"),
      );
    }
    mainWindow.on("closed", () => {
      mainWindow = null;
    });
  }

  void app.whenReady().then(async () => {
    settings = new AppSettingsStore(app.getPath("userData"));
    await settings.load();
    llm = options.createLlm?.() ?? new LocalLlm();
    aiSetup = options.createAISetup?.(app.getPath("userData"), llm) ?? new AISetup(app.getPath("userData"), {
      fetcher: net.fetch.bind(net) as typeof fetch,
      activate: config => { llm!.configure(config); llm!.setEnabled(true); },
      deactivate: () => llm!.setEnabled(false), stopRuntime: () => llm!.unload(),
    });
    aiSetup.onChange = state => {
      for (const window of BrowserWindow.getAllWindows()) window.webContents.send("unknot-code:ai-setup-state", state);
    };
    // SQLite database (unknotcode.db) lives in userData (see databaseService.ts).
    await service.init(app.getPath("userData"), resourceDirs());
    const install = async () => {
      await shutdown();
      quitting = true;
      autoUpdater.quitAndInstall(false, true);
    };
    updates = options.createUpdates?.(install) ?? new UpdateService(autoUpdater, { version: app.getVersion(), packaged: app.isPackaged,
      appImage: Boolean(process.env.APPIMAGE), portable: Boolean(process.env.PORTABLE_EXECUTABLE_FILE),
      ...await updateConfig(app.getPath("userData"), app.isPackaged) }, install);
    updates.onChange = state => mainWindow?.webContents.send("unknot-code:update-state", state);
    options.onReady?.({ graph: service, settings, llm, ai: aiSetup, updates });
    createWindow();
    aiSetup.setEnabled(settings.get().ai_features_enabled);
    updates.start();

    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });

  let quitting = false;
  let shuttingDown: Promise<void> | null = null;
  function shutdown(): Promise<void> {
    if (shuttingDown) return shuttingDown;
    updates?.dispose();
    shuttingDown = Promise.allSettled([(async () => {
      try { await aiSetup?.close(); } finally { await llm?.close(); }
    })(), service.dispose(), settings?.flush()]).then(results => {
      for (const result of results) if (result.status === "rejected") console.error(result.reason);
    });
    return shuttingDown;
  }
  app.on("before-quit", (event) => {
    if (quitting) return;
    event.preventDefault();
    quitting = true;
    void shutdown().finally(() => app.quit());
  });
}

