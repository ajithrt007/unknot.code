// Renderer-side API client. This is the ONLY file that talks to the
// Electron main process (via the preload bridge).

import type {
  LoadedGraph,
  MethodNode,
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
  getMethod: (projectId: string, id: string) =>
    invoke<MethodNode>("codegraph:get-method", {
      project_id: projectId,
      id,
    }),
  getCallers: (projectId: string, id: string) =>
    invoke<MethodNode[]>("codegraph:get-callers", {
      project_id: projectId,
      id,
    }),
  getCallees: (projectId: string, id: string) =>
    invoke<MethodNode[]>("codegraph:get-callees", {
      project_id: projectId,
      id,
    }),
  getMethodSource: (projectId: string, id: string) =>
    invoke<MethodSource>("codegraph:get-method-source", {
      project_id: projectId,
      id,
    }),
  saveMethodSource: (projectId: string, id: string, code: string) =>
    invoke<void>("codegraph:save-method-source", {
      project_id: projectId,
      id,
      code,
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
  onFilesChanged: (listener: (projectId: string) => void) =>
    window.electronAPI.on("project-files-changed", (p) =>
      listener(p as string),
    ),
  pickPath: () => window.electronAPI.pickPath(),
};
