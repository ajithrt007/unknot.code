import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { GraphView } from "./GraphView";
import { ClassExplorer } from "./ClassExplorer";
import { MethodEditor } from "./MethodEditor";
import { SearchPalette } from "./SearchPalette";
import { PanelDivider } from "./PanelDivider";
import type { ProjectTab } from "../workspace/useWorkspace";
import { dividerWidth, fitPanelWidths, panelResizeBounds, type Panel, type PanelLayout } from "../workspace/panelLayout";

const searchShortcutLabel =
  typeof navigator !== "undefined" && /mac/i.test(navigator.platform)
    ? "⌘⇧F"
    : "Ctrl+Shift+F";

export function ProjectWorkspace({
  tab,
  layout,
  onTogglePanel,
  onResizePanel,
  onSelect,
  onSave,
  onDraft,
  onReloadSource,
}: {
  tab: ProjectTab;
  layout: PanelLayout;
  onTogglePanel: (panel: Panel) => void;
  onResizePanel: (panel: Panel, width: number) => void;
  onSelect: (id: string | null) => void;
  onSave: (methodId: string, code: string) => Promise<void>;
  onDraft: (methodId: string, code: string) => void;
  onReloadSource: (methodId: string) => boolean;
}) {
  const selected = tab.selectedId
    ? (tab.loaded.graph.methods[tab.selectedId] ?? null)
    : null;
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
    // At a constrained window size, pin the other visible panel to its rendered
    // width so finishing a drag does not immediately redistribute both panels.
    const other = panel === "explorer" ? "editor" : "explorer";
    if (layout[`${other}Open`]) onResizePanel(other, widths[other]);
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
  const [focusRequest, setFocusRequest] = useState<{
    id: string;
    nonce: number;
  } | null>(null);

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

  // Every selection — explorer, graph node, or search — both selects the
  // method (editor + highlight) and focuses its graph node. The nonce
  // re-triggers focus even when re-selecting the already-selected node.
  const handleSelect = useCallback(
    (methodId: string | null) => {
      onSelect(methodId);
      if (methodId) setFocusRequest({ id: methodId, nonce: Date.now() });
    },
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
        <GraphView
          projectId={tab.loaded.project_id}
          graph={tab.loaded.graph}
          selectedId={tab.selectedId}
          onSelect={handleSelect}
          focusRequest={focusRequest}
        />
        {tab.loading && (
          <div className="refresh-indicator">Refreshing graph…</div>
        )}
        {tab.error && <div className="workspace-error">{tab.error}</div>}
      </main>
      {divider("editor")}
      <div id="editor-panel" className="workspace-panel workspace-panel--editor" hidden={!layout.editorOpen}>
        <MethodEditor
          method={selected}
          source={tab.source}
          projectId={tab.id}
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
        <span>{tab.title}</span>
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
