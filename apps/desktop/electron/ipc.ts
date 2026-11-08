import { ipcMain, BrowserWindow, dialog, shell, app } from "electron";
import { GraphService } from "./graphService";
import { LoadProgress } from "./types";

function emitProgress(window: BrowserWindow | null, p: LoadProgress): void {
  window?.webContents.send("project-load-progress", p);
}

export function registerIpc(mainWindow: BrowserWindow, service: GraphService): void {
  ipcMain.handle("codegraph:get-method-flow", (_event, args: { project_id: string; id: string; revision: string }) => service.methodFlow(args.project_id, args.id, args.revision));
  ipcMain.handle("codegraph:git-context", (_event, args: { project_id: string }) => service.gitContext(args.project_id));
  ipcMain.handle("codegraph:checkout-branch", (_event, args: { project_id: string; ref: string }) => service.checkoutBranch(args.project_id, args.ref));
  ipcMain.handle("codegraph:set-diff", (_event, args: { project_id: string; request: import("./types").DiffRequest | null }) => service.setDiff(args.project_id, args.request));
  ipcMain.handle("codegraph:diff-graph", (_event, args: { project_id: string; comparison_id: string; selected_id?: string | null }) => service.diffGraph(args.project_id, args.comparison_id, args.selected_id));
  ipcMain.handle("codegraph:method-diff-source", (_event, args: { project_id: string; comparison_id: string; id: string }) => service.methodDiffSource(args.project_id, args.comparison_id, args.id));
  ipcMain.handle("codegraph:baseline-source", (_event, args: { project_id: string; comparison_id: string; id: string }) => service.baselineSource(args.project_id, args.comparison_id, args.id));
  ipcMain.handle("codegraph:poll-git", () => service.pollGit());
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
      return service.closeProject(args.project_id);
    },
  );

  ipcMain.handle(
    "codegraph:delete-project",
    (_event, args: { project_id: string }) => {
      return service.deleteProject(args.project_id);
    },
  );

  ipcMain.handle(
    "codegraph:get-focus-graph",
    (_event, args: { project_id: string; id: string }) =>
      service.focus(args.project_id, args.id),
  );

  ipcMain.handle(
    "codegraph:get-root-methods",
    (_event, args: { project_id: string }) => service.roots(args.project_id),
  );

  ipcMain.handle(
    "codegraph:list-class-methods",
    (_event, args: { project_id: string; id: string }) =>
      service.classMethods(args.project_id, args.id),
  );

  ipcMain.handle("codegraph:list-classes", (_event, args: { project_id: string }) => service.classes(args.project_id));
  ipcMain.handle("codegraph:search-symbols", (_event, args: { project_id: string; query: string }) => service.symbols(args.project_id, args.query));
  ipcMain.handle("codegraph:complete-method-name", (_event, args: { project_id: string; prefix: string }) => service.completions(args.project_id, args.prefix));
  ipcMain.handle("codegraph:set-active-project", (_event, args: { project_id: string | null }) => service.setActiveProject(args.project_id));

  ipcMain.handle(
    "codegraph:get-method-source",
    (_event, args: { project_id: string; id: string }) =>
      service.methodSource(args.project_id, args.id),
  );

  ipcMain.handle(
    "codegraph:save-method-source",
    (_event, args: { project_id: string; id: string; code: string; version: string }) =>
      service.saveMethodSource(args.project_id, args.id, args.code, args.version),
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
