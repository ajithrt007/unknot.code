import { app, BrowserWindow } from "electron";
import * as path from "node:path";
import { registerIpc } from "./ipc";
import { GraphService } from "./graphService";

let mainWindow: BrowserWindow | null = null;
const isDev = process.argv.includes("--dev");
const service = new GraphService();
let ipcRegistered = false;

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
    title: "CodeGraph",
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
    registerIpc(mainWindow, service);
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
  // SQLite database (codegraph.db) lives in userData (see db/client.ts).
  await service.init(app.getPath("userData"), resourceDirs());
  createWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

let quitting = false;
app.on("before-quit", (event) => {
  if (quitting) return;
  event.preventDefault();
  quitting = true;
  void service.dispose().catch(console.error).finally(() => app.quit());
});
