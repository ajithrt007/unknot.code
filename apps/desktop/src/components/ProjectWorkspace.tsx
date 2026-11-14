import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { graphColorVariables } from "../graph/colors";
import { DependencyWarnings } from "./DependencyWarnings";
import { BranchControls } from "./BranchControls";
import { ExecutionFlowView } from "./ExecutionFlowView";
import { GraphView } from "./GraphView";
import { ClassExplorer } from "./ClassExplorer";
import { MethodDiffEditor } from "./MethodDiffEditor";
import { MethodEditor } from "./MethodEditor";
import { SearchPalette } from "./SearchPalette";
import { PanelDivider } from "./PanelDivider";
import { TraversalBreadcrumbs } from "./TraversalBreadcrumbs";
import type { NavigationIntent } from "../workspace/breadcrumbs";
import type { SourceLocation } from "../domain/method";
import type { ProjectTab } from "../workspace/useWorkspace";
import { dividerWidth, fitPanelWidths, panelResizeBounds, type Panel, type PanelLayout } from "../workspace/panelLayout";

const searchShortcutLabel =
  typeof navigator !== "undefined" && /mac/i.test(navigator.platform)
    ? "⌘⇧F"
    : "Ctrl+Shift+F";

export function ProjectWorkspace({
  tab,
  aiEnabled,
  layout,
  onTogglePanel,
  onResizePanel,
  onViewChange,
  onTargetChange,
  onCheckout,
  onSelect,
  onSave,
  onDraft,
  onReloadSource,
}: {
  tab: ProjectTab;
  aiEnabled: boolean;
  layout: PanelLayout;
  onTogglePanel: (panel: Panel) => void;
  onResizePanel: (panel: Panel, width: number) => void;
  onViewChange: (view: ProjectTab["view"]) => void;
  onTargetChange: (ref: string) => void;
  onCheckout: (ref: string) => Promise<void>;
  onSelect: (id: string | null, intent: NavigationIntent) => Promise<boolean>;
  onSave: (methodId: string, code: string) => Promise<void>;
  onDraft: (methodId: string, code: string) => void;
  onReloadSource: (methodId: string) => boolean;
}) {
  const selected = tab.selectedId
    ? (tab.loaded.graph.methods[tab.selectedId] ?? null)
    : null;
  const diffMode = tab.view.startsWith("diff-");
  const changedSelection = !!tab.selectedId && diffMode && !!tab.diff?.node_changes[tab.selectedId];
  const historical = !!tab.selectedId && diffMode && tab.diff?.node_changes[tab.selectedId] === "removed";
  const [reveal, setReveal] = useState<{ id: string; revision: string; location: SourceLocation; nonce: number } | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const container = useRef<HTMLElement>(null);
  const [workspaceWidth, setWorkspaceWidth] = useState(0);
  const [dragLayout, setDragLayout] = useState<PanelLayout | null>(null);
  const displayedLayout = dragLayout ?? layout;
  const widths = fitPanelWidths(displayedLayout, workspaceWidth);

  useLayoutEffect(() => {
    const element = container.current;
    if (!element) return;
    setWorkspaceWidth(element.clientWidth);
    const observer = new ResizeObserver(entries => setWorkspaceWidth(entries[0].contentRect.width));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const commitResize = (panel: Panel, width: number) => {
    onResizePanel(panel, width);
    setDragLayout(null);
  };
  const divider = (panel: Panel) => {
    if (!layout[`${panel}Open`]) return null;
    const bounds = panelResizeBounds(panel, displayedLayout, workspaceWidth);
    return <PanelDivider
      panel={panel}
      width={widths[panel]}
      {...bounds}
      onResize={width => setDragLayout(current => ({
        ...(current ?? { ...layout, explorerWidth: widths.explorer, editorWidth: widths.editor }),
        [`${panel}Width`]: width,
      }))}
      onCommit={width => commitResize(panel, width)}
      onCancel={() => setDragLayout(null)}
    />;
  };
  // Graph focus follows the last completed selection, not a pending request.
  const focusedId = tab.breadcrumbs[tab.breadcrumbs.length - 1]?.id ?? null;

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        (event.metaKey || event.ctrlKey) &&
        event.shiftKey &&
        event.code === "KeyF"
      ) {
        const target = event.target as HTMLElement | null;
        if (
          target &&
          (target.tagName === "INPUT" ||
            target.tagName === "TEXTAREA" ||
            target.tagName === "SELECT" ||
            target.isContentEditable)
        ) {
          return;
        }
        event.preventDefault();
        setSearchOpen(true);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const handleSelect = useCallback(
    (methodId: string | null) => { void onSelect(methodId, { kind: "lookup" }); },
    [onSelect],
  );

  const handleSearchPick = (methodId: string) => {
    setSearchOpen(false);
    handleSelect(methodId);
  };

  return (
    <section className="project-workspace" ref={container} style={{
      ...graphColorVariables,
      gridTemplateColumns: `${widths.explorer}px ${layout.explorerOpen ? dividerWidth : 0}px minmax(0, 1fr) ${layout.editorOpen ? dividerWidth : 0}px ${widths.editor}px`,
    }}>
      {searchOpen && (
        <SearchPalette
          projectId={tab.loaded.project_id}
          revision={tab.loaded.revision}
          onPick={handleSearchPick}
          onClose={() => setSearchOpen(false)}
        />
      )}
      <div id="explorer-panel" className="workspace-panel workspace-panel--explorer" hidden={!layout.explorerOpen}>
        <ClassExplorer
          projectId={tab.id}
          revision={tab.loaded.revision}
          selectedId={tab.selectedId}
          onSelect={handleSelect}
        />
      </div>
      {divider("explorer")}
      <main className="project-workspace__graph">
        <div className="workspace-graph-surface" hidden={tab.view === "execution"}>
        <GraphView
          projectId={tab.loaded.project_id}
          graph={tab.loaded.graph}
          selectedId={focusedId}
          onSelect={id => { void onSelect(id, { kind: "traverse" }); }}
          focusRequest={tab.focusRequest}
          diff={diffMode ? tab.diff ?? undefined : undefined}
          onToggleEditor={() => onTogglePanel("editor")}
          rightInset={layout.editorOpen ? widths.editor + dividerWidth : 0}
        />
        </div>
        {tab.view === "execution" && <ExecutionFlowView
          projectId={tab.id} methodId={historical ? null : tab.selectedId} revision={tab.loaded.revision}
          source={historical ? null : tab.source} pending={tab.loading || tab.repositoryBusy || tab.draft !== null || focusedId !== tab.selectedId}
          editorOpen={layout.editorOpen} onEditorOpenChange={open => { if (open !== layout.editorOpen) onTogglePanel("editor"); }}
          rightInset={layout.editorOpen ? widths.editor + dividerWidth : 0}
          onNavigate={id => { void onSelect(id, { kind: "traverse" }); }} onReveal={(location, openPanel = true) => { if (openPanel && !layout.editorOpen) onTogglePanel("editor"); if (tab.selectedId) setReveal(current => ({ id: tab.selectedId!, revision: tab.loaded.revision, location, nonce: (current?.nonce ?? 0) + 1 })); }} />}
        {diffMode && <div className="diff-legend" role="status">
          {tab.view === "diff-branch" && !tab.targetRef ? "Choose a branch to compare against" : tab.diffStatus === "updating" ? "Updating comparison… Previous results are outdated." : tab.diffStatus === "error" ? "Something went wrong." : tab.diff ? <>
            <span>+{tab.diff.counts.added} added</span>
            <span>{tab.diff.counts.modified} modified</span>
            <span>−{tab.diff.counts.removed} removed</span>
            <span className="diff-impact-changed">Changed methods</span><span className="diff-impact-affected">Affected callers</span>
            {!Object.values(tab.diff.counts).some(Boolean) && <strong>No changed methods</strong>}
          </> : "Preparing comparison…"}
        </div>}
        {!diffMode && !tab.repositoryBusy && !tab.repositoryError && <DependencyWarnings current={tab.loaded.warnings} />}
        {(tab.repositoryBusy || tab.repositoryError) && <div className="repository-overlay" role="status">{tab.repositoryError ?? "Updating after branch switch…"}</div>}
        {tab.loading && !tab.repositoryBusy && (
          <div className="refresh-indicator">Refreshing graph…</div>
        )}
        {tab.error && <div className="workspace-error">{tab.error}</div>}
      </main>
      {divider("editor")}
      <div id="editor-panel" className="workspace-panel workspace-panel--editor" hidden={!layout.editorOpen}>
        {changedSelection ? <MethodDiffEditor
          method={selected} comparison={tab.diffStatus === "ready" ? tab.sourceDiff : null}
          pending={tab.repositoryBusy || tab.loading || tab.diffStatus === "updating" || tab.diffStatus === "ready" && !tab.sourceDiff && !tab.error}
          failed={tab.diffStatus === "error" || !!tab.error || !!tab.repositoryError}
        /> : <MethodEditor
          onNavigate={id => { void onSelect(id, { kind: "traverse" }); }}
          aiEnabled={aiEnabled}
          revision={tab.loaded.revision}
          explanationReady={focusedId === tab.selectedId && !tab.loading && !tab.repositoryBusy && !tab.repositoryError}
          visible={layout.editorOpen}
          reveal={reveal?.id === tab.selectedId && reveal.revision === tab.loaded.revision && tab.draft === null ? reveal : undefined}
          method={tab.repositoryBusy || tab.repositoryError ? null : selected}
          source={tab.repositoryBusy || tab.repositoryError ? null : tab.source}
          projectId={tab.id}
          draft={tab.draft}
          onDraft={(code) => onDraft(selected!.id, code)}
          onReload={() => onReloadSource(selected!.id)}
          onSave={(code) => onSave(selected!.id, code)}
        />}
      </div>
      <footer className="bottom-bar">
        <button
          title={layout.explorerOpen ? "Hide explorer" : "Show explorer"}
          aria-label="Toggle explorer"
          aria-controls="explorer-panel"
          aria-pressed={layout.explorerOpen}
          onClick={() => onTogglePanel("explorer")}
        >‹›</button>
        <TraversalBreadcrumbs trail={tab.breadcrumbs}
          onPick={(id, index) => { void onSelect(id, { kind: "breadcrumb", index }); }} />
        {tab.git && <BranchControls projectId={tab.id} context={tab.git} target={tab.targetRef}
          needsTarget={tab.view === "diff-branch" && !tab.targetRef} busy={tab.repositoryBusy}
          onTarget={onTargetChange} onCheckout={onCheckout} />}
        <label className="view-picker">View
          <select aria-label="View" value={tab.view} disabled={tab.repositoryBusy} onChange={event => onViewChange(event.target.value as ProjectTab["view"])}>
            <option value="default">Default</option>
            {tab.git && <option value="diff-uncommitted">Diff view: Uncommitted changes</option>}
            {tab.git && <option value="diff-branch">Diff view: Compare with branch</option>}
            <option value="execution">Code execution flow view</option>
          </select>
        </label>
        <button
          title={`Search methods (${searchShortcutLabel})`}
          onClick={() => setSearchOpen(true)}
        >
          Search {searchShortcutLabel}
        </button>
        <button
          title={layout.editorOpen ? "Hide code editor" : "Show code editor"}
          aria-label="Toggle code editor"
          aria-controls="editor-panel"
          aria-pressed={layout.editorOpen}
          onClick={() => onTogglePanel("editor")}
        >
          ‹›
        </button>
      </footer>
    </section>
  );
}
