import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { GraphView } from "./GraphView";
import { ExecutionFlowView } from "./ExecutionFlowView";
import type { SourceLocation } from "../domain/method";
import { ClassExplorer } from "./ClassExplorer";
import { MethodEditor } from "./MethodEditor";
import { SearchPalette } from "./SearchPalette";
import { PanelDivider } from "./PanelDivider";
import { TraversalBreadcrumbs } from "./TraversalBreadcrumbs";
import type { NavigationIntent } from "../workspace/breadcrumbs";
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
  onSelect: (id: string | null, intent: NavigationIntent) => Promise<boolean>;
  onSave: (methodId: string, code: string) => Promise<void>;
  onDraft: (methodId: string, code: string) => void;
  onReloadSource: (methodId: string) => boolean;
}) {
  const selected = tab.selectedId
    ? (tab.loaded.graph.methods[tab.selectedId] ?? null)
    : null;
  const [searchOpen, setSearchOpen] = useState(false);
  const [reveal, setReveal] = useState<{ methodId: string; revision: string; location: SourceLocation; nonce: number } | null>(null);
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
        <div className="workspace-graph-surface" hidden={tab.view !== "default"}>
        <GraphView
          projectId={tab.loaded.project_id}
          graph={tab.loaded.graph}
          selectedId={focusedId}
          onSelect={id => { void onSelect(id, { kind: "traverse" }); }}
          focusRequest={tab.focusRequest}
        />
        </div>
        {tab.view === "execution" && <ExecutionFlowView
          projectId={tab.id} methodId={tab.selectedId} revision={tab.loaded.revision} source={tab.source}
          pending={tab.loading || tab.draft !== null || focusedId !== tab.selectedId}
          onNavigate={id => { void onSelect(id, { kind: "traverse" }); }}
          onReveal={location => {
            if (!layout.editorOpen) onTogglePanel("editor");
            if (tab.selectedId) setReveal(current => ({ methodId: tab.selectedId!, revision: tab.loaded.revision, location, nonce: (current?.nonce ?? 0) + 1 }));
          }}
        />}
        {tab.loading && (
          <div className="refresh-indicator">Refreshing graph…</div>
        )}
        {tab.error && <div className="workspace-error">{tab.error}</div>}
      </main>
      {divider("editor")}
      <div id="editor-panel" className="workspace-panel workspace-panel--editor" hidden={!layout.editorOpen}>
        <MethodEditor
          onNavigate={id => { void onSelect(id, { kind: "traverse" }); }}
          aiEnabled={aiEnabled}
          method={selected}
          source={tab.source}
          projectId={tab.id}
          revision={tab.loaded.revision}
          explanationReady={focusedId === tab.selectedId && !tab.loading}
          visible={layout.editorOpen}
          reveal={reveal?.methodId === tab.selectedId && reveal.revision === tab.loaded.revision && tab.draft === null ? reveal : null}
          draft={tab.draft}
          onDraft={(code) => onDraft(selected!.id, code)}
          onReload={() => onReloadSource(selected!.id)}
          onSave={(code) => onSave(selected!.id, code)}
        />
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
        <label className="view-picker">View
          <select aria-label="View" value={tab.view} onChange={event => onViewChange(event.target.value as ProjectTab["view"])}>
            <option value="default">Default</option>
            <option value="diff" disabled>Diff view</option>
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
