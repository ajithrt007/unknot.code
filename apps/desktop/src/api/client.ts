// Renderer-side API client. This is the ONLY file that talks to the
// Electron main process (via the preload bridge).

import type {
  AnalysisWarning,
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
  getMethodFlow: (projectId: string, id: string, revision: string) => invoke<MethodFlow>("codegraph:get-method-flow", { project_id: projectId, id, revision }),
  getGitContext: (projectId: string) => invoke<GitContext | null>("codegraph:git-context", { project_id: projectId }),
  checkoutBranch: (projectId: string, ref: string) => invoke<void>("codegraph:checkout-branch", { project_id: projectId, ref }),
  setDiff: (projectId: string, request: DiffRequest | null) => invoke<void>("codegraph:set-diff", { project_id: projectId, request }),
  getDiffGraph: (projectId: string, comparison: string, selected?: string | null) => invoke<DiffGraph>("codegraph:diff-graph", { project_id: projectId, comparison_id: comparison, selected_id: selected }),
  getMethodDiffSource: (projectId: string, comparison: string, id: string) => invoke<MethodDiffSource>("codegraph:method-diff-source", { project_id: projectId, comparison_id: comparison, id }),
  getBaselineSource: (projectId: string, comparison: string, id: string) => invoke<MethodSource>("codegraph:baseline-source", { project_id: projectId, comparison_id: comparison, id }),
  pollGit: () => invoke<void>("codegraph:poll-git"),
  onRepositoryStatus: (listener: (status: RepositoryStatus) => void) => window.electronAPI.on("repository-status", p => listener(p as RepositoryStatus)),
  onDiffStatus: (listener: (status: DiffStatus) => void) => window.electronAPI.on("diff-status", p => listener(p as DiffStatus)),
  listProjects: () =>
    invoke<ProjectSummary[]>("codegraph:list-projects"),
  openProject: (path: string) =>
    invoke<LoadedGraph>("codegraph:open-project", { path }),
  loadProject: (projectId: string) =>
    invoke<LoadedGraph>("codegraph:load-project", { project_id: projectId }),
  refreshProject: (projectId: string) =>
    invoke<LoadedGraph>("codegraph:refresh-project", {
      project_id: projectId,
    }),
  closeProject: (projectId: string) =>
    invoke<void>("codegraph:close-project", { project_id: projectId }),
  deleteProject: (projectId: string) =>
    invoke<void>("codegraph:delete-project", { project_id: projectId }),
  getFocusGraph: (projectId: string, id: string) =>
    invoke<MethodGraph>("codegraph:get-focus-graph", {
      project_id: projectId,
      id,
    }),
  getRoots: (projectId: string) => invoke<LoadedGraph>("codegraph:get-root-methods", { project_id: projectId }),
  listClasses: (projectId: string) => invoke<{ id: string; name: string; count: number }[]>("codegraph:list-classes", { project_id: projectId }),
  listClassMethods: (projectId: string, id: string) => invoke<MethodNode[]>("codegraph:list-class-methods", { project_id: projectId, id }),
  searchSymbols: (projectId: string, query: string) => invoke<MethodNode[]>("codegraph:search-symbols", { project_id: projectId, query }),
  completeMethodName: (projectId: string, prefix: string) => invoke<MethodNode[]>("codegraph:complete-method-name", { project_id: projectId, prefix }),
  setActiveProject: (projectId: string | null) => invoke<void>("codegraph:set-active-project", { project_id: projectId }),
  getMethodSource: (projectId: string, id: string) =>
    invoke<MethodSource>("codegraph:get-method-source", {
      project_id: projectId,
      id,
    }),
  saveMethodSource: (projectId: string, id: string, code: string, version: string) =>
    invoke<MethodSource>("codegraph:save-method-source", {
      project_id: projectId,
      id,
      code,
      version,
    }),
  searchMethods: (projectId: string, query: string) =>
    invoke<SearchMatch[]>("codegraph:search-methods", {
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
