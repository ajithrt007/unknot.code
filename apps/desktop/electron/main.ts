import { app, BrowserWindow } from "electron";
import * as path from "node:path";
import { registerIpc } from "./ipc";
import { GraphService } from "./graphService";

let mainWindow: BrowserWindow | null = null;
const isDev = process.argv.includes("--dev");
const service = new GraphService();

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
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 800,
    minHeight: 600,
    title: "CodeGraph",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  service.onFilesChanged = (projectId: string) => {
    mainWindow?.webContents.send("project-files-changed", projectId);
  };

  registerIpc(mainWindow, service);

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

void app.whenReady().then(() => {
  // SQLite database (codegraph.db) lives in userData (see db/client.ts).
  service.init(app.getPath("userData"), resourceDirs());
  createWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

app.on("before-quit", () => {
  service.dispose();
});
