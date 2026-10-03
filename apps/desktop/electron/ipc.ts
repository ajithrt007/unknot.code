import { ipcMain, BrowserWindow, dialog, shell, app } from "electron";
import { GraphService } from "./graphService";
import { LoadProgress } from "./types";

function emitProgress(window: BrowserWindow | null, p: LoadProgress): void {
  window?.webContents.send("project-load-progress", p);
}

export function registerIpc(mainWindow: BrowserWindow, service: GraphService): void {
  ipcMain.handle("codegraph:list-projects", () => service.listProjects());

  ipcMain.handle(
    "codegraph:open-project",
    (event, args: { path: string }) => {
      const win = BrowserWindow.fromWebContents(event.sender);
      return service.openProject(args.path, (p) => emitProgress(win, p));
    },
  );

  ipcMain.handle(
    "codegraph:load-project",
    (event, args: { project_id: string }) => {
      const win = BrowserWindow.fromWebContents(event.sender);
      return service.loadProject(args.project_id, (p) => emitProgress(win, p));
    },
  );

  ipcMain.handle(
    "codegraph:refresh-project",
    (_event, args: { project_id: string }) =>
      service.refreshProject(args.project_id),
  );

  ipcMain.handle(
    "codegraph:close-project",
    (_event, args: { project_id: string }) => {
      service.closeProject(args.project_id);
    },
  );

  ipcMain.handle(
    "codegraph:delete-project",
    (_event, args: { project_id: string }) => {
      service.deleteProject(args.project_id);
    },
  );

  ipcMain.handle(
    "codegraph:get-method",
    (_event, args: { project_id: string; id: string }) =>
      service.method(args.project_id, args.id),
  );

  ipcMain.handle(
    "codegraph:get-callers",
    (_event, args: { project_id: string; id: string }) =>
      service.callers(args.project_id, args.id),
  );

  ipcMain.handle(
    "codegraph:get-callees",
    (_event, args: { project_id: string; id: string }) =>
      service.callees(args.project_id, args.id),
  );

  ipcMain.handle(
    "codegraph:get-method-source",
    (_event, args: { project_id: string; id: string }) =>
      service.methodSource(args.project_id, args.id),
  );

  ipcMain.handle(
    "codegraph:save-method-source",
    (_event, args: { project_id: string; id: string; code: string }) =>
      service.saveMethodSource(args.project_id, args.id, args.code),
  );

  ipcMain.handle(
    "codegraph:search-methods",
    (_event, args: { project_id: string; query: string }) =>
      service.searchMethods(args.project_id, args.query),
  );

  ipcMain.handle("codegraph:pick-path", async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender) ?? mainWindow;
    const result = await dialog.showOpenDialog(win!, {
      properties: ["openFile", "openDirectory"],
      filters: [
        { name: ".NET", extensions: ["sln", "csproj"] },
        { name: "All files", extensions: ["*"] },
      ],
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    return result.filePaths[0];
  });

  ipcMain.handle("codegraph:open-external", (_event, args: { url: string }) =>
    shell.openExternal(args.url),
  );

  ipcMain.handle("codegraph:app-version", () => app.getVersion());
}
