import { useCallback, useEffect, useRef, useState } from "react";
import { backend } from "../api/client";
import type { LoadedGraph, MethodSource, ProjectSummary } from "../domain/method";
import { EditorDrafts } from "./editorDrafts";

export interface ProjectTab {
  id: string; title: string; loaded: LoadedGraph; selectedId: string | null;
  source: MethodSource | null; rightOpen: boolean; loading: boolean; error: string | null;
  draft: string | null;
}
export interface OpenLogLine { time: string; text: string }
const key = (id: string) => `codegraph:lastSelected:${id}`;
function stored(id: string): string | null { try { return localStorage.getItem(key(id)); } catch { return null; } }
function remember(id: string, method: string | null): void {
  try { if (method) localStorage.setItem(key(id), method); else localStorage.removeItem(key(id)); } catch { /* Optional UI preference. */ }
}
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

export function useWorkspace() {
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [tabs, setTabs] = useState<ProjectTab[]>([]);
  const tabsRef = useRef(tabs); tabsRef.current = tabs;
  const [activeTab, setActiveTab] = useState("projects");
  const [opening, setOpening] = useState(false);
  const [openLog, setOpenLog] = useState<OpenLogLine[]>([]);
  const [openProgress, setOpenProgress] = useState<{ current: number; total: number; stage: string } | null>(null);
  const [openFailed, setOpenFailed] = useState(false);
  const openingTarget = useRef<string | null>(null);
  const generations = useRef(new Map<string, number>());
  const drafts = useRef(new EditorDrafts());
  const sourceVersions = useRef(new Map<string, string>());
  const saves = useRef(new Map<string, Promise<void>>());
  const selections = useRef(new Map<string, string | null>());
  const appendLog = useCallback((text: string) => setOpenLog(lines => [...lines.slice(-199), { time: new Date().toLocaleTimeString(), text }]), []);
  const reloadProjects = useCallback(() => backend.listProjects().then(setProjects).catch(() => undefined), []);
  useEffect(() => { void reloadProjects(); }, [reloadProjects]);
  useEffect(() => { void backend.setActiveProject(activeTab === "projects" ? null : activeTab).catch(() => undefined); }, [activeTab]);
  useEffect(() => backend.onLoadProgress(progress => {
    if (openingTarget.current !== progress.target) return;
    appendLog(progress.detail); setOpenProgress(progress);
  }), [appendLog]);

  const select = useCallback(async (projectId: string, id: string | null, refresh = false) => {
    const existing = tabsRef.current.find(tab => tab.id === projectId);
    const changingMethod = existing && existing.selectedId !== id;
    if (changingMethod && drafts.current.get(projectId, existing.selectedId) !== undefined) {
      if (!window.confirm("Discard unsaved method changes?")) return;
      drafts.current.clear(projectId);
    }
    const keepDraft = drafts.current.get(projectId, id) !== undefined;
    const generation = (generations.current.get(projectId) ?? 0) + 1;
    generations.current.set(projectId, generation);
    selections.current.set(projectId, id);
    remember(projectId, id);
    setTabs(current => current.map(tab => tab.id === projectId ? {
      ...tab, selectedId: id,
      source: refresh || !changingMethod ? tab.source : null,
      draft: changingMethod ? null : tab.draft,
    } : tab));
    try {
      let sourceError: string | null = null;
      const [graph, source] = await Promise.all([
        id ? backend.getFocusGraph(projectId, id) : backend.getRoots(projectId).then(result => result.graph),
        id && !keepDraft ? backend.getMethodSource(projectId, id).catch(error => { sourceError = message(error); return null; }) : Promise.resolve(null),
      ]);
      if (generations.current.get(projectId) !== generation) return;
      const preserveDraft = drafts.current.get(projectId, id) !== undefined;
      if (source && !preserveDraft && id) sourceVersions.current.set(projectId + "\0" + id, source.version);
      setTabs(current => current.map(tab => tab.id === projectId ? {
        ...tab, loaded: { ...tab.loaded, graph },
        source: keepDraft || preserveDraft || (refresh && sourceError) ? tab.source : source,
        error: sourceError,
      } : tab));
    } catch (error) {
      if (generations.current.get(projectId) !== generation) return;
      if (id) {
        if (drafts.current.get(projectId, id) !== undefined) {
          setTabs(current => current.map(tab => tab.id === projectId ? {
            ...tab, error: "This method changed during indexing. Your unsaved code is preserved; copy it before selecting another method.",
          } : tab));
          return;
        }
        // A signature edit or deletion invalidates the previous symbol id.
        remember(projectId, null);
        const roots = await backend.getRoots(projectId).catch(() => null);
        if (generations.current.get(projectId) !== generation || !roots) return;
        setTabs(current => current.map(tab => tab.id === projectId ? { ...tab, loaded: roots, selectedId: null, source: null, error: message(error) } : tab));
      }
    }
  }, []);

  useEffect(() => backend.onIndexStatus(status => {
    setTabs(current => current.map(tab => tab.id === status.project_id ? {
      ...tab, loading: ["queued", "indexing"].includes(status.status), error: status.error ?? null,
      loaded: { ...tab.loaded, status: status.status, revision: status.revision ?? tab.loaded.revision },
    } : tab));
    if (!status.revision) return;
    const existing = tabsRef.current.find(tab => tab.id === status.project_id);
    if (!existing) return;
    const selectedId = selections.current.has(status.project_id) ? selections.current.get(status.project_id)! : existing.selectedId;
    void select(status.project_id, selectedId, true);
  }), [select]);

  const addLoaded = useCallback((loaded: LoadedGraph) => {
    setTabs(current => {
      const existing = current.find(tab => tab.id === loaded.project_id);
      if (existing) return current;
      const title = loaded.source_path.split(/[\\/]/).pop()?.replace(/\.(sln|csproj)$/i, "") || "Project";
      return [...current, { id: loaded.project_id, title, loaded, selectedId: null, source: null, rightOpen: true,
        loading: ["queued", "indexing"].includes(loaded.status), error: loaded.error, draft: null }];
    });
    setActiveTab(loaded.project_id);
    const id = stored(loaded.project_id);
    if (id) void select(loaded.project_id, id);
  }, [select]);
  const open = useCallback(async (target: string, recent: boolean) => {
    setOpenLog([]); setOpenProgress(null); setOpenFailed(false); setOpening(true);
    openingTarget.current = recent ? projects.find(project => project.id === target)?.path ?? target : target;
    try { addLoaded(await (recent ? backend.loadProject(target) : backend.openProject(target))); await reloadProjects(); }
    catch (error) { appendLog(`Failed: ${message(error)}`); setOpenFailed(true); }
    finally { setOpening(false); openingTarget.current = null; }
  }, [addLoaded, appendLog, projects, reloadProjects]);
  const openPath = useCallback((path: string) => open(path, false), [open]);
  const openRecent = useCallback((id: string) => open(id, true), [open]);
  const removeTab = useCallback((id: string) => {
    drafts.current.clear(id);
    selections.current.delete(id);
    for (const key of sourceVersions.current.keys()) if (key.startsWith(id + "\0")) sourceVersions.current.delete(key);
    generations.current.set(id, (generations.current.get(id) ?? 0) + 1);
    setTabs(current => current.filter(tab => tab.id !== id));
    setActiveTab(current => current === id ? "projects" : current);
  }, []);
  const closeTab = useCallback((id: string) => {
    const tab = tabsRef.current.find(tab => tab.id === id);
    if (tab && drafts.current.get(id, tab.selectedId) !== undefined && !window.confirm("Close this project and discard unsaved changes?")) return;
    removeTab(id); void backend.closeProject(id).catch(console.error);
  }, [removeTab]);
  const deleteProject = useCallback(async (id: string) => {
    try { await backend.deleteProject(id); removeTab(id); remember(id, null); await reloadProjects(); }
    catch (error) { window.alert(message(error)); }
  }, [removeTab, reloadProjects]);
  const toggleEditor = useCallback((id: string) => setTabs(current => current.map(tab => tab.id === id ? { ...tab, rightOpen: !tab.rightOpen } : tab)), []);
  const changeDraft = useCallback((projectId: string, methodId: string, code: string) => {
    const tab = tabsRef.current.find(tab => tab.id === projectId);
    if (tab?.selectedId !== methodId || !tab.source) return;
    drafts.current.set(projectId, methodId, code, tab.source.code, saves.current.has(projectId + "\0" + methodId));
    setTabs(current => current.map(tab => tab.id === projectId ? { ...tab, draft: drafts.current.get(projectId, methodId) ?? null } : tab));
  }, []);
  const reloadSource = useCallback((projectId: string, methodId: string) => {
    if (drafts.current.get(projectId, methodId) !== undefined && !window.confirm("Reload source and discard unsaved changes?")) return false;
    drafts.current.clear(projectId);
    setTabs(current => current.map(tab => tab.id === projectId ? { ...tab, draft: null } : tab));
    void select(projectId, methodId);
    return true;
  }, [select]);
  const saveSource = useCallback(async (projectId: string, methodId: string, code: string) => {
    const key = projectId + "\0" + methodId;
    const previous = saves.current.get(key) ?? Promise.resolve();
    const operation = previous.catch(() => undefined).then(async () => {
      try {
        const version = sourceVersions.current.get(key);
        if (!version) throw new Error("Reload this method before saving.");
        const source = await backend.saveMethodSource(projectId, methodId, code, version);
        sourceVersions.current.set(key, source.version);
        drafts.current.saved(projectId, methodId, code);
        setTabs(current => current.map(tab => tab.id === projectId && tab.selectedId === methodId && tab.source ? {
          ...tab, source, draft: drafts.current.get(projectId, methodId) ?? null,
        } : tab));
      } catch (error) {
        setTabs(current => current.map(tab => tab.id === projectId ? { ...tab, error: message(error) } : tab));
        throw error;
      }
    });
    saves.current.set(key, operation);
    try { await operation; } finally { if (saves.current.get(key) === operation) saves.current.delete(key); }
  }, []);
  const dismissOpenLog = useCallback(() => { setOpenLog([]); setOpenProgress(null); setOpenFailed(false); }, []);
  return { projects, tabs, activeTab, opening, openLog, openProgress, openFailed, setActiveTab,
    openPath, openRecent, closeTab, deleteProject, dismissOpenLog, select, toggleEditor, saveSource, changeDraft, reloadSource };
}
