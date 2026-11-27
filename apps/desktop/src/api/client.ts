// Renderer-side API client. This is the ONLY file that talks to the
// Electron main process (via the preload bridge).

import type {
  AnalysisWarning,
  AppSettings,
  AISetupState,
  AppUpdateState,
  ExplanationRequest,
  SelectionExplanationRequest,
  ExplanationResult,
  ExplanationStatus,
  LoadedGraph,
  GitContext,
  DiffRequest,
  DiffGraph,
  DiffStatus,
  RepositoryStatus,
  MethodNode,
  MethodGraph,
  MethodSource,
  MethodDiffSource,
  MethodFlow,
  ProjectSummary,
  SearchMatch,
} from "../domain/method";

declare global {
  interface Window {
    electronAPI: {
      invoke(channel: string, args?: unknown): Promise<unknown>;
      on(channel: string, listener: (payload: unknown) => void): () => void;
      pickPath(): Promise<string | null>;
      openExternal(url: string): Promise<void>;
      appVersion(): Promise<string>;
    };
  }
}

async function invoke<T>(channel: string, args?: unknown): Promise<T> {
  return window.electronAPI.invoke(channel, args) as Promise<T>;
}

export const backend = {
  getGitContext: (projectId: string) => invoke<GitContext | null>("unknotcode:git-context", { project_id: projectId }),
  checkoutBranch: (projectId: string, ref: string) => invoke<void>("unknotcode:checkout-branch", { project_id: projectId, ref }),
  setDiff: (projectId: string, request: DiffRequest | null) => invoke<void>("unknotcode:set-diff", { project_id: projectId, request }),
  getDiffGraph: (projectId: string, comparison: string, selected?: string | null) => invoke<DiffGraph>("unknotcode:diff-graph", { project_id: projectId, comparison_id: comparison, selected_id: selected }),
  getMethodDiffSource: (projectId: string, comparison: string, id: string) => invoke<MethodDiffSource>("unknotcode:method-diff-source", { project_id: projectId, comparison_id: comparison, id }),
  getBaselineSource: (projectId: string, comparison: string, id: string) => invoke<MethodSource>("unknotcode:baseline-source", { project_id: projectId, comparison_id: comparison, id }),
  pollGit: () => invoke<void>("unknotcode:poll-git"),
  onRepositoryStatus: (listener: (status: RepositoryStatus) => void) => window.electronAPI.on("repository-status", p => listener(p as RepositoryStatus)),
  onDiffStatus: (listener: (status: DiffStatus) => void) => window.electronAPI.on("diff-status", p => listener(p as DiffStatus)),
  getAISetupState: () => invoke<AISetupState>("unknot-code:get-ai-setup-state"),
  retryAISetup: () => invoke<AISetupState>("unknot-code:retry-ai-setup"),
  clearLocalAIFiles: () => invoke<AISetupState>("unknot-code:clear-local-ai-files"),
  onAISetupState: (listener: (state: AISetupState) => void) =>
    window.electronAPI.on("unknot-code:ai-setup-state", payload => listener(payload as AISetupState)),
  getUpdateState: () => invoke<AppUpdateState>("unknot-code:get-update-state"),
  checkUpdates: (manual = true) => invoke<AppUpdateState>("unknot-code:check-updates", { manual }),
  downloadUpdate: () => invoke<AppUpdateState>("unknot-code:download-update"),
  installUpdate: () => invoke<void>("unknot-code:install-update"),
  onUpdateState: (listener: (state: AppUpdateState) => void) =>
    window.electronAPI.on("unknot-code:update-state", payload => listener(payload as AppUpdateState)),
  getSettings: () => invoke<AppSettings>("unknot-code:get-settings"),
  setAIEnabled: (enabled: boolean) => invoke<AppSettings>("unknot-code:set-ai-enabled", { enabled }),
  onSettingsChanged: (listener: (settings: AppSettings) => void) =>
    window.electronAPI.on("unknot-code:settings-changed", payload => listener(payload as AppSettings)),
  explanationStatus: () => invoke<ExplanationStatus>("unknot-code:llm-status"),
  explainMethod: (request: ExplanationRequest) => invoke<ExplanationResult>("unknot-code:explain-method", request),
  explainSelection: (request: SelectionExplanationRequest) => invoke<ExplanationResult>("unknot-code:explain-selection", request),
  cancelExplanation: (requestId: string) => invoke<void>("unknot-code:cancel-explanation", { request_id: requestId }),
  listProjects: () =>
    invoke<ProjectSummary[]>("unknotcode:list-projects"),
  openProject: (path: string) =>
    invoke<LoadedGraph>("unknotcode:open-project", { path }),
  loadProject: (projectId: string) =>
    invoke<LoadedGraph>("unknotcode:load-project", { project_id: projectId }),
  refreshProject: (projectId: string) =>
    invoke<LoadedGraph>("unknotcode:refresh-project", {
      project_id: projectId,
    }),
  closeProject: (projectId: string) =>
    invoke<void>("unknotcode:close-project", { project_id: projectId }),
  deleteProject: (projectId: string) =>
    invoke<void>("unknotcode:delete-project", { project_id: projectId }),
  getFocusGraph: (projectId: string, id: string) =>
    invoke<MethodGraph>("unknotcode:get-focus-graph", {
      project_id: projectId,
      id,
    }),
  getRoots: (projectId: string) => invoke<LoadedGraph>("unknotcode:get-root-methods", { project_id: projectId }),
  listClasses: (projectId: string) => invoke<{ id: string; name: string; count: number }[]>("unknotcode:list-classes", { project_id: projectId }),
  listClassMethods: (projectId: string, id: string) => invoke<MethodNode[]>("unknotcode:list-class-methods", { project_id: projectId, id }),
  searchSymbols: (projectId: string, query: string) => invoke<MethodNode[]>("unknotcode:search-symbols", { project_id: projectId, query }),
  completeMethodName: (projectId: string, prefix: string) => invoke<MethodNode[]>("unknotcode:complete-method-name", { project_id: projectId, prefix }),
  setActiveProject: (projectId: string | null) => invoke<void>("unknotcode:set-active-project", { project_id: projectId }),
  getMethodSource: (projectId: string, id: string) =>
    invoke<MethodSource>("unknotcode:get-method-source", {
      project_id: projectId,
      id,
    }),
  getMethodFlow: (projectId: string, id: string, revision: string) =>
    invoke<MethodFlow>("unknotcode:get-method-flow", { project_id: projectId, id, revision }),
  saveMethodSource: (projectId: string, id: string, code: string, version: string) =>
    invoke<MethodSource>("unknotcode:save-method-source", {
      project_id: projectId,
      id,
      code,
      version,
    }),
  searchMethods: (projectId: string, query: string) =>
    invoke<SearchMatch[]>("unknotcode:search-methods", {
      project_id: projectId,
      query,
    }),
  onLoadProgress: (
    listener: (payload: {
      target: string;
      stage: string;
      detail: string;
      current: number;
      total: number;
    }) => void,
  ) => window.electronAPI.on("project-load-progress", (p) => listener(p as never)),
  onIndexStatus: (listener: (status: { project_id: string; status: string; error?: string; revision?: string; warnings?: AnalysisWarning[] }) => void) =>
    window.electronAPI.on("project-index-status", p => listener(p as never)),
  pickPath: () => window.electronAPI.pickPath(),
};
