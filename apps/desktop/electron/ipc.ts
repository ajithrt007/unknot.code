import { ipcMain, BrowserWindow, dialog, shell, app } from "electron";
import { GraphService } from "./graphService";
import type { LlmService, AISetupService } from "./application";
import { AppSettingsStore } from "./appSettings";
import { UpdateService } from "./updateService";
import { ExplanationRequest, SelectionExplanationRequest, LoadProgress, AppSettings } from "./types";

function emitProgress(window: BrowserWindow | null, p: LoadProgress): void {
  window?.webContents.send("project-load-progress", p);
}

export function registerIpc(mainWindow: BrowserWindow, service: GraphService, llm: LlmService, settings: AppSettingsStore, updates: UpdateService, aiSetup: AISetupService): void {
  let settingsWork: Promise<unknown> = Promise.resolve();
  const changeAI = (enabled: boolean, clear = false): Promise<AppSettings> => {
    const operation = settingsWork.catch(() => undefined).then(async () => {
      const next = await settings.setAIEnabled(enabled);
      if (clear) aiSetup.clearFiles();
      else aiSetup.setEnabled(next.ai_features_enabled);
      for (const window of BrowserWindow.getAllWindows()) window.webContents.send("unknot-code:settings-changed", next);
      return next;
    });
    settingsWork = operation;
    return operation;
  };
  ipcMain.handle("unknot-code:get-ai-setup-state", () => aiSetup.getState());
  ipcMain.handle("unknot-code:retry-ai-setup", () => aiSetup.retry());
  ipcMain.handle("unknot-code:clear-local-ai-files", async () => {
    await changeAI(false, true);
    return aiSetup.snapshot();
  });
  ipcMain.handle("unknot-code:get-update-state", () => updates.get());
  ipcMain.handle("unknot-code:check-updates", (_event, request?: { manual?: boolean }) => updates.check(request?.manual !== false));
  ipcMain.handle("unknot-code:download-update", () => updates.download());
  ipcMain.handle("unknot-code:install-update", () => updates.restart());
  ipcMain.handle("unknot-code:get-settings", () => settings.get());
  ipcMain.handle("unknot-code:set-ai-enabled", (_event, request: { enabled: boolean }) => changeAI(request?.enabled));
  ipcMain.handle("unknot-code:llm-status", async () => {
    const state = aiSetup.snapshot();
    if (!state.enabled || state.status !== "ready") return { enabled: state.enabled, ready: false, error: state.error };
    return { ...await llm.status(), ready: true };
  });
  const owners = new Set<number>();
  for (const [channel, selection] of [["unknot-code:explain-method", false], ["unknot-code:explain-selection", true]] as const) {
    ipcMain.handle(channel, (event, request: ExplanationRequest | SelectionExplanationRequest) => {
      if (!request || typeof request.request_id !== "string" || request.request_id.length > 200) throw new Error("Invalid explanation request");
      if (selection && !("selection" in request)) throw new Error("Selection is required");
      const state = aiSetup.snapshot();
      if (!state.enabled || state.status !== "ready") return { request_id: request.request_id,
        error: { code: state.enabled ? "setup" : "disabled", message: state.enabled
          ? state.error ?? "AI setup is in progress. See Settings for download progress." : "AI features are turned off in Settings." } };
      const owner = event.sender.id;
      if (!owners.has(owner)) {
        owners.add(owner);
        event.sender.once("destroyed", () => { llm.cancelOwner(owner); owners.delete(owner); });
      }
      return llm.explain(owner, request.request_id, selection,
        () => service.explanationContext(request), async () => { await service.explanationContext(request); });
    });
  }
  ipcMain.handle("unknot-code:cancel-explanation", (event, request: { request_id: string }) => {
    if (typeof request?.request_id === "string") llm.cancel(event.sender.id, request.request_id);
  });
  ipcMain.handle("unknotcode:git-context", (_event, args: { project_id: string }) => service.gitContext(args.project_id));
  ipcMain.handle("unknotcode:checkout-branch", (_event, args: { project_id: string; ref: string }) => service.checkoutBranch(args.project_id, args.ref));
  ipcMain.handle("unknotcode:set-diff", (_event, args: { project_id: string; request: import("./types").DiffRequest | null }) => service.setDiff(args.project_id, args.request));
  ipcMain.handle("unknotcode:diff-graph", (_event, args: { project_id: string; comparison_id: string; selected_id?: string | null }) => service.diffGraph(args.project_id, args.comparison_id, args.selected_id));
  ipcMain.handle("unknotcode:method-diff-source", (_event, args: { project_id: string; comparison_id: string; id: string }) => service.methodDiffSource(args.project_id, args.comparison_id, args.id));
  ipcMain.handle("unknotcode:baseline-source", (_event, args: { project_id: string; comparison_id: string; id: string }) => service.baselineSource(args.project_id, args.comparison_id, args.id));
  ipcMain.handle("unknotcode:poll-git", () => service.pollGit());
  ipcMain.handle("unknotcode:list-projects", () => service.listProjects());

  ipcMain.handle(
    "unknotcode:open-project",
    (event, args: { path: string }) => {
      const win = BrowserWindow.fromWebContents(event.sender);
      return service.openProject(args.path, (p) => emitProgress(win, p));
    },
  );

  ipcMain.handle(
    "unknotcode:load-project",
    (event, args: { project_id: string }) => {
      const win = BrowserWindow.fromWebContents(event.sender);
      return service.loadProject(args.project_id, (p) => emitProgress(win, p));
    },
  );

  ipcMain.handle(
    "unknotcode:refresh-project",
    (_event, args: { project_id: string }) =>
      service.refreshProject(args.project_id),
  );

  ipcMain.handle(
    "unknotcode:close-project",
    (_event, args: { project_id: string }) => {
      return service.closeProject(args.project_id);
    },
  );

  ipcMain.handle(
    "unknotcode:delete-project",
    (_event, args: { project_id: string }) => {
      return service.deleteProject(args.project_id);
    },
  );

  ipcMain.handle(
    "unknotcode:get-focus-graph",
    (_event, args: { project_id: string; id: string }) =>
      service.focus(args.project_id, args.id),
  );

  ipcMain.handle(
    "unknotcode:get-root-methods",
    (_event, args: { project_id: string }) => service.roots(args.project_id),
  );

  ipcMain.handle(
    "unknotcode:list-class-methods",
    (_event, args: { project_id: string; id: string }) =>
      service.classMethods(args.project_id, args.id),
  );

  ipcMain.handle("unknotcode:list-classes", (_event, args: { project_id: string }) => service.classes(args.project_id));
  ipcMain.handle("unknotcode:search-symbols", (_event, args: { project_id: string; query: string }) => service.symbols(args.project_id, args.query));
  ipcMain.handle("unknotcode:complete-method-name", (_event, args: { project_id: string; prefix: string }) => service.completions(args.project_id, args.prefix));
  ipcMain.handle("unknotcode:set-active-project", (_event, args: { project_id: string | null }) => service.setActiveProject(args.project_id));

  ipcMain.handle(
    "unknotcode:get-method-flow",
    (_event, args: { project_id: string; id: string; revision: string }) =>
      service.methodFlow(args?.project_id, args?.id, args?.revision),
  );

  ipcMain.handle(
    "unknotcode:get-method-source",
    (_event, args: { project_id: string; id: string }) =>
      service.methodSource(args.project_id, args.id),
  );

  ipcMain.handle(
    "unknotcode:save-method-source",
    (_event, args: { project_id: string; id: string; code: string; version: string }) =>
      service.saveMethodSource(args.project_id, args.id, args.code, args.version),
  );

  ipcMain.handle(
    "unknotcode:search-methods",
    (_event, args: { project_id: string; query: string }) =>
      service.searchMethods(args.project_id, args.query),
  );

  ipcMain.handle("unknotcode:pick-path", async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender) ?? mainWindow;
    const result = await dialog.showOpenDialog(win!, {
      properties: ["openFile", "openDirectory"],
      filters: [
        { name: "C# and Python", extensions: ["sln", "csproj", "py"] },
        { name: "All files", extensions: ["*"] },
      ],
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    return result.filePaths[0];
  });

  ipcMain.handle("unknotcode:open-external", (_event, args: { url: string }) =>
    shell.openExternal(args.url),
  );

  ipcMain.handle("unknotcode:app-version", () => app.getVersion());
}
