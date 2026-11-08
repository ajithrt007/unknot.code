import { app, BrowserWindow, net } from "electron";
import * as path from "node:path";
import { registerIpc } from "./ipc";
import { GraphService } from "./graphService";
import { LocalLlm } from "./localLlm";
import { AISetup } from "./aiSetup";
import { AppSettingsStore } from "./appSettings";
import { autoUpdater } from "electron-updater";
import { UpdateService, updateConfig } from "./updateService";

app.setName("UnKnot Code");

let mainWindow: BrowserWindow | null = null;
const isDev = process.argv.includes("--dev");
const service = new GraphService();
let llm: LocalLlm | null = null;
let aiSetup: AISetup;
let ipcRegistered = false;
let settings: AppSettingsStore;
let updates: UpdateService;

function resourceDirs(): string[] {
  if (!app.isPackaged) {
    return [path.join(app.getAppPath(), "resources")];
  }
  // `process.resourcesPath` in the packaged app already contains
  // extraResources at its root (`.../resources/roslyn-bridge`).
  const resourcesPath = (process as unknown as { resourcesPath?: string })
    .resourcesPath;
  return resourcesPath ? [resourcesPath] : [];
}

function createWindow(): void {
  const icon = path.join(app.getAppPath(), app.isPackaged ? "dist/renderer/icon.png" : "public/icon.png");
  if (process.platform === "darwin") app.dock?.setIcon(icon);
  mainWindow = new BrowserWindow({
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
    },
  });

  service.onRepositoryStatus = status => mainWindow?.webContents.send("repository-status", status);
  service.onDiffStatus = status => mainWindow?.webContents.send("diff-status", status);
  service.onIndexStatus = (status) => {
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
  llm = new LocalLlm();
  aiSetup = new AISetup(app.getPath("userData"), {
    fetcher: net.fetch.bind(net) as typeof fetch,
    activate: config => { llm!.configure(config); llm!.setEnabled(true); },
    deactivate: () => llm!.setEnabled(false), stopRuntime: () => llm!.unload(),
  });
  aiSetup.onChange = state => {
    for (const window of BrowserWindow.getAllWindows()) window.webContents.send("unknot-code:ai-setup-state", state);
  };
  // SQLite database (codegraph.db) lives in userData (see db/client.ts).
  await service.init(app.getPath("userData"), resourceDirs());
  updates = new UpdateService(autoUpdater, { version: app.getVersion(), packaged: app.isPackaged,
    appImage: Boolean(process.env.APPIMAGE), portable: Boolean(process.env.PORTABLE_EXECUTABLE_FILE),
    ...await updateConfig(app.getPath("userData"), app.isPackaged) }, async () => {
    await shutdown();
    quitting = true;
    autoUpdater.quitAndInstall(false, true);
  });
  updates.onChange = state => mainWindow?.webContents.send("unknot-code:update-state", state);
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
