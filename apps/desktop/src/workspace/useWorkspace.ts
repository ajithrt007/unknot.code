import { useCallback, useEffect, useRef, useState } from "react";
import { backend } from "../api/client";
import type { LoadedGraph, MethodSource, ProjectSummary, GitContext, DiffGraph, WorkspaceView, MethodDiffSource } from "../domain/method";
import { EditorDrafts } from "./editorDrafts";
import { updateBreadcrumbs, type BreadcrumbEntry, type NavigationIntent } from "./breadcrumbs";

export interface ProjectTab {
  id: string; title: string; loaded: LoadedGraph; selectedId: string | null;
  source: MethodSource | null; sourceDiff: MethodDiffSource | null; loading: boolean; error: string | null;
  draft: string | null;
  view: WorkspaceView; git: GitContext | null; targetRef: string; repositoryBusy: boolean; repositoryError: string | null;
  diff: DiffGraph | null; diffStatus: "idle" | "updating" | "ready" | "error"; diffError: string | null;
  breadcrumbs: BreadcrumbEntry[];
  focusRequest: { id: string; nonce: number } | null;
}
export interface OpenLogLine { time: string; text: string }
const key = (id: string) => `unknotcode:lastSelected:${id}`;
function stored(id: string): string | null {
  try {
    const legacy = `codegraph:lastSelected:${id}`;
    const value = localStorage.getItem(key(id)) ?? localStorage.getItem(legacy);
    if (value !== null) localStorage.setItem(key(id), value);
    localStorage.removeItem(legacy);
    return value;
  } catch { return null; }
}
function remember(id: string, method: string | null): void {
  try { if (method) localStorage.setItem(key(id), method); else localStorage.removeItem(key(id)); } catch { /* Optional UI preference. */ }
}
const targetKey = (id: string) => `unknotcode:comparisonTarget:${id}`;
function storedTarget(id: string): string {
  try {
    const legacy = `codegraph:comparisonTarget:${id}`;
    const value = localStorage.getItem(targetKey(id)) ?? localStorage.getItem(legacy);
    if (value !== null) localStorage.setItem(targetKey(id), value);
    localStorage.removeItem(legacy);
    return value ?? "";
  } catch { return ""; }
}
function rememberTarget(id: string, ref: string): void {
  try { if (ref) localStorage.setItem(targetKey(id), ref); else localStorage.removeItem(targetKey(id)); } catch { /* Optional UI preference. */ }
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
  const navigations = useRef(new Map<string, { id: string | null; intent: NavigationIntent }>());
  const appendLog = useCallback((text: string) => setOpenLog(lines => [...lines.slice(-199), { time: new Date().toLocaleTimeString(), text }]), []);
  const reloadProjects = useCallback(() => backend.listProjects().then(setProjects).catch(() => undefined), []);
  useEffect(() => { void reloadProjects(); }, [reloadProjects]);
  useEffect(() => { void backend.setActiveProject(["projects", "settings"].includes(activeTab) ? null : activeTab).catch(() => undefined); }, [activeTab]);
  useEffect(() => backend.onLoadProgress(progress => {
    if (openingTarget.current !== progress.target) return;
    appendLog(progress.detail); setOpenProgress(progress);
  }), [appendLog]);

  const select = useCallback(async (projectId: string, id: string | null, intent: NavigationIntent = { kind: "lookup" }, comparison?: DiffGraph): Promise<boolean> => {
    const existing = tabsRef.current.find(tab => tab.id === projectId);
    if (existing?.repositoryBusy || existing?.repositoryError) return false;
    const diffMode = existing?.view.startsWith("diff-") ?? false;
    const diff = comparison ?? existing?.diff;
    if (diffMode && !diff) return false;
    const change = id && diffMode ? diff?.node_changes[id] : undefined;
    const historical = change === "removed";
    if (intent.kind === "breadcrumb" && existing?.breadcrumbs[intent.index]?.id !== id) return false;
    const refresh = intent.kind === "refresh";
    const changingMethod = existing && existing.selectedId !== id;
    if (changingMethod && drafts.current.get(projectId, existing.selectedId) !== undefined) {
      if (!window.confirm("Discard unsaved method changes?")) return false;
      drafts.current.clear(projectId);
    }
    const keepDraft = drafts.current.get(projectId, id) !== undefined;
    const generation = (generations.current.get(projectId) ?? 0) + 1;
    generations.current.set(projectId, generation);
    selections.current.set(projectId, id);
    if (!refresh) navigations.current.set(projectId, { id, intent });
    // If indexing overtakes a user navigation, its refresh completes the same
    // intent rather than losing the pending breadcrumb update.
    const pending = navigations.current.get(projectId);
    const navigation = pending?.id === id ? pending.intent : intent;
    setTabs(current => current.map(tab => tab.id === projectId ? {
      ...tab, selectedId: id,
      source: refresh || !changingMethod ? tab.source : null,
      sourceDiff: null,
      draft: changingMethod ? null : tab.draft,
    } : tab));
    try {
      let sourceError: string | null = null;
      let sourceDiff: MethodDiffSource | null = null;
      const [graph, source] = await Promise.all([
        diffMode && diff ? backend.getDiffGraph(projectId, diff.comparison_id, historical ? null : id).then(result => result.graph) : id ? backend.getFocusGraph(projectId, id) : backend.getRoots(projectId).then(result => result.graph),
        id && !keepDraft ? (change && diff ? backend.getMethodDiffSource(projectId, diff.comparison_id, id).then(result => {
          sourceDiff = result; return result.modified ?? result.original;
        }) : backend.getMethodSource(projectId, id)).catch(error => { sourceError = change ? "Could not load code comparison." : message(error); return null; }) : Promise.resolve(null),
      ]);
      if (generations.current.get(projectId) !== generation) return false;
      if (id && !graph.methods[id]) throw new Error(`Focused method missing from graph: ${id}`);
      const preserveDraft = drafts.current.get(projectId, id) !== undefined;
      if (source && !preserveDraft && id && !change) sourceVersions.current.set(projectId + "\0" + id, source.version);
      setTabs(current => current.map(tab => tab.id === projectId ? {
        ...tab, loaded: { ...tab.loaded, graph }, sourceDiff,
        source: keepDraft || preserveDraft || (refresh && sourceError) ? tab.source : source,
        error: sourceError,
        breadcrumbs: updateBreadcrumbs(tab.breadcrumbs, graph, id, navigation),
        focusRequest: id ? (navigation.kind === "refresh" ? tab.focusRequest : { id, nonce: generation }) : null,
      } : tab));
      navigations.current.delete(projectId);
      if (!historical) remember(projectId, id);
      return true;
    } catch (error) {
      if (generations.current.get(projectId) !== generation) return false;
      if (diffMode) {
        setTabs(current => current.map(tab => tab.id === projectId ? { ...tab, error: message(error) } : tab));
        return false;
      }
      if (id) {
        if (drafts.current.get(projectId, id) !== undefined) {
          setTabs(current => current.map(tab => tab.id === projectId ? {
            ...tab, error: "This method changed during indexing. Your unsaved code is preserved; copy it before selecting another method.",
          } : tab));
          navigations.current.delete(projectId);
          return false;
        }
        // A signature edit or deletion invalidates the previous symbol id.
        const roots = await backend.getRoots(projectId).catch(() => null);
        if (generations.current.get(projectId) !== generation) return false;
        if (roots) {
          remember(projectId, null);
          selections.current.set(projectId, null);
          setTabs(current => current.map(tab => tab.id === projectId ? {
            ...tab, loaded: roots, selectedId: null, source: null, draft: null,
            breadcrumbs: [], focusRequest: null, error: message(error),
          } : tab));
        } else {
          selections.current.set(projectId, existing?.breadcrumbs[existing.breadcrumbs.length - 1]?.id ?? null);
          setTabs(current => current.map(tab => tab.id === projectId ? {
            ...tab, selectedId: tab.breadcrumbs[tab.breadcrumbs.length - 1]?.id ?? null,
            source: existing?.source ?? null, draft: null, error: message(error),
          } : tab));
        }
      } else {
        selections.current.set(projectId, existing?.breadcrumbs[existing.breadcrumbs.length - 1]?.id ?? null);
        setTabs(current => current.map(tab => tab.id === projectId ? {
          ...tab, selectedId: tab.breadcrumbs[tab.breadcrumbs.length - 1]?.id ?? null,
          source: existing?.source ?? null, draft: null, error: message(error),
        } : tab));
      }
      navigations.current.delete(projectId);
      return false;
    }
  }, []);

  const renderedViews = useRef(new Map<string, WorkspaceView>());
  useEffect(() => {
    for (const tab of tabs) {
      const previous = renderedViews.current.get(tab.id);
      renderedViews.current.set(tab.id, tab.view);
      // Finish source and breadcrumb navigation in the newly committed view.
      if (previous !== undefined && previous !== tab.view && !tab.view.startsWith("diff-"))
        void select(tab.id, tab.selectedId, { kind: "refresh" });
    }
    for (const id of renderedViews.current.keys())
      if (!tabs.some(tab => tab.id === id)) renderedViews.current.delete(id);
  }, [tabs, select]);

  useEffect(() => backend.onIndexStatus(status => {
    setTabs(current => current.map(tab => tab.id === status.project_id ? {
      ...tab, loading: ["queued", "indexing"].includes(status.status), error: status.error ?? null,
      loaded: { ...tab.loaded, status: status.status, revision: status.revision ?? tab.loaded.revision,
        ...(status.warnings ? { warnings: status.warnings } : {}) },
    } : tab));
    if (!status.revision) return;
    const existing = tabsRef.current.find(tab => tab.id === status.project_id);
    if (!existing) return;
    if (existing.view.startsWith("diff-")) return;
    const selectedId = selections.current.has(status.project_id) ? selections.current.get(status.project_id)! : existing.selectedId;
    void select(status.project_id, selectedId, { kind: "refresh" });
  }), [select]);

  useEffect(() => {
    if (!backend.onRepositoryStatus || !backend.onDiffStatus) return;
    const repository = backend.onRepositoryStatus(status => {
      const tab = tabsRef.current.find(t => t.id === status.project_id);
      if (!tab) return;
      const busy = status.switching || status.refreshing;
      if (busy && !tab.repositoryBusy) {
        generations.current.set(tab.id, (generations.current.get(tab.id) ?? 0) + 1);
        selections.current.delete(tab.id); navigations.current.delete(tab.id);
        for (const key of sourceVersions.current.keys()) if (key.startsWith(tab.id + "\0")) sourceVersions.current.delete(key);
      }
      setTabs(current => current.map(t => t.id === status.project_id ? {
        ...t, git: status.context, repositoryBusy: busy, repositoryError: status.unavailable ?? null,
        ...(busy ? { source: null, sourceDiff: null, selectedId: null, breadcrumbs: [], focusRequest: null } : {}),
        ...(status.error ? { error: status.error } : {}),
        ...(!status.context && t.view.startsWith("diff-") ? { view: "default" as const, diff: null } : {}),
      } : t));
    });
    const diff = backend.onDiffStatus(status => {
      if (status.status !== "ready") generations.current.set(status.project_id, (generations.current.get(status.project_id) ?? 0) + 1);
      setTabs(current => current.map(tab => tab.id === status.project_id ? {
        ...tab, ...(status.status !== "ready" ? { sourceDiff: null } : {}), diffStatus: status.status, diffError: status.error ?? null,
        ...(status.result ? { diff: status.result } : {}),
      } : tab));
      if (status.result) {
        const tab = tabsRef.current.find(t => t.id === status.project_id);
        if (!tab?.view.startsWith("diff-")) return;
        const selected = tab.selectedId && (status.result.graph.methods[tab.selectedId] || !tab.selectedId.startsWith("baseline:")) ? tab.selectedId : null;
        void select(tab.id, selected, { kind: "refresh" }, status.result);
      }
    });
    return () => { repository(); diff(); };
  }, [select]);
  useEffect(() => {
    if (typeof document === "undefined" || !backend.pollGit) return;
    const poll = () => { if (document.visibilityState === "visible") void backend.pollGit().catch(() => undefined); };
    const timer = window.setInterval(poll, 2000);
    window.addEventListener("focus", poll);
    document.addEventListener("visibilitychange", poll);
    return () => { window.clearInterval(timer); window.removeEventListener("focus", poll); document.removeEventListener("visibilitychange", poll); };
  }, []);

  const addLoaded = useCallback((loaded: LoadedGraph) => {
    const alreadyOpen = tabsRef.current.some(tab => tab.id === loaded.project_id);
    setTabs(current => {
      const existing = current.find(tab => tab.id === loaded.project_id);
      if (existing) return current;
      const title = loaded.source_path.split(/[\\/]/).pop()?.replace(/\.(sln|csproj)$/i, "") || "Project";
      return [...current, { id: loaded.project_id, title, loaded, selectedId: null, source: null, sourceDiff: null,
        loading: ["queued", "indexing"].includes(loaded.status), error: loaded.error, draft: null,
        breadcrumbs: [], focusRequest: null, view: "default", git: null, targetRef: storedTarget(loaded.project_id), repositoryBusy: false, repositoryError: null, diff: null, diffStatus: "idle", diffError: null }];
    });
    void backend.getGitContext?.(loaded.project_id).then(git => {
      setTabs(current => current.map(tab => tab.id === loaded.project_id ? { ...tab, git } : tab));
    }).catch(() => undefined);
    setActiveTab(loaded.project_id);
    const id = stored(loaded.project_id);
    if (id && !alreadyOpen) void select(loaded.project_id, id);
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
    navigations.current.delete(id);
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
    try { await backend.deleteProject(id); removeTab(id); remember(id, null); rememberTarget(id, ""); await reloadProjects(); }
    catch (error) { window.alert(message(error)); }
  }, [removeTab, reloadProjects]);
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
    void select(projectId, methodId, { kind: "refresh" });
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
  const setView = useCallback((projectId: string, view: WorkspaceView) => {
    const tab = tabsRef.current.find(t => t.id === projectId);
    if (!tab || tab.view === view || tab.repositoryBusy || view.startsWith("diff-") && !tab.git) return;
    generations.current.set(projectId, (generations.current.get(projectId) ?? 0) + 1);
    setTabs(current => current.map(t => t.id === projectId ? { ...t, view, sourceDiff: null, diffError: null,
      breadcrumbs: view.startsWith("diff-") ? t.breadcrumbs : t.breadcrumbs.filter(crumb => !crumb.id.startsWith("baseline:")),
      diffStatus: view.startsWith("diff-") ? "updating" : "idle",
      ...(!view.startsWith("diff-") && t.selectedId?.startsWith("baseline:") ? { selectedId: null, source: null, breadcrumbs: [], focusRequest: null } : {}),
    } : t));
    if (view === "diff-branch" && !tab.targetRef) { void backend.setDiff(projectId, null); return; }
    void backend.setDiff(projectId, view.startsWith("diff-") ? { mode: view === "diff-branch" ? "branch" : "uncommitted", target_ref: tab.targetRef || undefined } : null)
      .catch(error => setTabs(current => current.map(t => t.id === projectId ? { ...t, diffStatus: "error", diffError: message(error) } : t)));
  }, []);
  const setTarget = useCallback((projectId: string, targetRef: string) => {
    const tab = tabsRef.current.find(t => t.id === projectId);
    rememberTarget(projectId, targetRef);
    if (tab?.view === "diff-branch") generations.current.set(projectId, (generations.current.get(projectId) ?? 0) + 1);
    setTabs(current => current.map(t => t.id === projectId ? { ...t, targetRef,
      ...(t.view === "diff-branch" ? { sourceDiff: null, diffStatus: "updating" as const } : {}) } : t));
    if (tab?.view === "diff-branch") void backend.setDiff(projectId, targetRef ? { mode: "branch", target_ref: targetRef } : null)
      .catch(error => setTabs(current => current.map(t => t.id === projectId ? { ...t, diffStatus: "error", diffError: message(error) } : t)));
  }, []);
  const checkoutBranch = useCallback(async (projectId: string, ref: string) => {
    const tab = tabsRef.current.find(t => t.id === projectId);
    const affected = tabsRef.current.filter(t => t.git?.root === tab?.git?.root);
    await Promise.all([...saves.current.values()]);
    if (affected.some(t => drafts.current.get(t.id, t.selectedId) !== undefined || t.draft !== null))
      throw new Error("Resolve unsaved changes before switching branches.");
    await backend.checkoutBranch(projectId, ref);
  }, []);
  const dismissOpenLog = useCallback(() => { setOpenLog([]); setOpenProgress(null); setOpenFailed(false); }, []);
  return { projects, tabs, activeTab, opening, openLog, openProgress, openFailed, setActiveTab,
    openPath, openRecent, closeTab, deleteProject, dismissOpenLog, select, saveSource, changeDraft, reloadSource, setView, setTarget, checkoutBranch };
}
