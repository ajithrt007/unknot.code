// Renderer-side API client. This is the ONLY file that talks to the
// Electron main process (via the preload bridge).

import type {
  LoadedGraph,
  MethodNode,
  MethodGraph,
  MethodSource,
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
  onIndexStatus: (listener: (status: { project_id: string; status: string; error?: string; revision?: string }) => void) =>
    window.electronAPI.on("project-index-status", p => listener(p as never)),
  pickPath: () => window.electronAPI.pickPath(),
};
