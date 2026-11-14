import { useEffect, useMemo, useRef, useState } from "react";
import ReactFlow, { Background, BaseEdge, Controls, EdgeLabelRenderer, Handle, Position, type EdgeProps, type NodeProps, type ReactFlowInstance } from "reactflow";
import { backend } from "../api/client";
import type { MethodFlow, MethodSource, SourceLocation } from "../domain/method";
import { toExecutionFlow, type FlowNodeData } from "../graph/adapter";
import { renderEdgeRoute, executionStartViewport, type Point } from "../graph/positioning";
import { flowMatchesSource } from "../workspace/executionFlow";
import { useControlPan } from "../graph/useControlPan";

function ExecutionNode({ data, selected }: NodeProps<FlowNodeData>) {
  const { node, canNavigate, onNavigate } = data;
  return <div className={`execution-node execution-node--${node.kind}${data.outcome ? ` execution-node--${data.outcome}` : ""}${selected ? " execution-node--selected" : ""}`}>
    <Handle type="target" position={Position.Left} isConnectable={false} />
    <div className="execution-node__kind">{node.kind === "switch_case" ? "Switch case" : node.kind === "code" ? "Code" : node.kind}</div>
    <pre className={node.kind === "code" || node.kind === "loop" ? "nodrag nowheel" : undefined} title={node.label}>{node.label}</pre>
    {node.calls.map(call => <button key={call.target_id} className="nodrag nopan" disabled={!canNavigate}
      title={`Open execution flow for ${call.label}`} onClick={event => { event.stopPropagation(); onNavigate(call.target_id); }}>
      Open {call.label} →
    </button>)}
    <Handle type="source" position={Position.Right} isConnectable={false} />
  </div>;
}

function ExecutionGroup({ data, selected }: NodeProps<FlowNodeData>) {
  return <div className={`execution-group execution-group--${data.region!.kind}${selected ? " execution-group--selected" : ""}`}>
    <div className="execution-group__label" title={data.region!.label}>{data.region!.label}</div>
  </div>;
}

function ExecutionEdge({ id, data, sourceX, sourceY, targetX, targetY, markerEnd, style, label }: EdgeProps<{ points?: Point[]; color?: string }>) {
  const route = renderEdgeRoute(data?.points, { x: sourceX, y: sourceY }, { x: targetX, y: targetY }, true);
  if (!route) return null;
  return <>
    <BaseEdge id={id} path={route.path} style={style} markerEnd={markerEnd} />
    {label && <EdgeLabelRenderer><div className="execution-edge-label nopan" title={String(label)}
      style={{ color: data?.color, transform: `translate(-50%, -50%) translate(${route.label.x}px, ${route.label.y}px)` }}>{label}</div></EdgeLabelRenderer>}
  </>;
}

const nodeTypes = { execution: ExecutionNode, executionGroup: ExecutionGroup };
const edgeTypes = { execution: ExecutionEdge };

export function ExecutionFlowView({ projectId, methodId, revision, source, pending, onReveal, onNavigate, editorOpen = false, onEditorOpenChange, rightInset = 0 }: {
  projectId: string;
  methodId: string | null;
  revision: string;
  source: MethodSource | null;
  pending: boolean;
  onReveal: (location: SourceLocation, openPanel?: boolean) => void;
  onNavigate: (id: string) => void;
  editorOpen?: boolean;
  onEditorOpenChange?: (open: boolean) => void;
  rightInset?: number;
}) {
  const [response, setResponse] = useState<{ key: string; result?: MethodFlow; error?: string } | null>(null);
  const [retry, setRetry] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [blockTrail, setBlockTrail] = useState<{ key: string; ids: string[] }>({ key: "", ids: [] });
  const panelBeforeClick = useRef(editorOpen);
  const clickTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const container = useRef<HTMLDivElement>(null);
  const [instance, setInstance] = useState<ReactFlowInstance | null>(null);
  const controlPan = useControlPan(instance);
  const key = JSON.stringify([projectId, methodId, revision, retry]);
  useEffect(() => () => { if (clickTimer.current) clearTimeout(clickTimer.current); }, [key, pending]);
  useEffect(() => {
    setSelectedId(null);
    if (!methodId || pending) return;
    let cancelled = false;
    void backend.getMethodFlow(projectId, methodId, revision).then(result => {
      if (!cancelled) setResponse({ key, result });
    }, error => {
      if (!cancelled) setResponse({ key, error: String(error instanceof Error ? error.message : error) });
    });
    return () => { cancelled = true; };
  }, [key, projectId, methodId, revision, pending]);
  const current = response?.key === key ? response : null;
  const result = current?.result;
  const canNavigate = !pending && !!result && flowMatchesSource(result, source);
  const graph = useMemo(() => result?.flow?.status === "available"
    ? toExecutionFlow(result.flow, canNavigate, onNavigate) : null, [result, canNavigate, onNavigate]);
  useEffect(() => {
    if (!instance || !selectedId) return;
    const node = instance.getNode(selectedId);
    const position = node?.positionAbsolute ?? node?.position;
    if (position) void instance.setCenter(position.x + (node?.width ?? 260) / 2 + rightInset / (2 * instance.getZoom()),
      position.y + (node?.height ?? 80) / 2, { zoom: instance.getZoom(), duration: 200 });
  }, [instance, selectedId, rightInset]);
  const refresh = async () => {
    setRefreshing(true);
    try { await backend.refreshProject(projectId); setRetry(value => value + 1); }
    catch (error) { setResponse({ key, error: String(error instanceof Error ? error.message : error) }); }
    finally { setRefreshing(false); }
  };

  const trail = blockTrail.key === key ? blockTrail.ids : [];
  const selectBlock = (id: string, breadcrumbIndex?: number, openPanel = true) => {
    const node = graph?.nodes.find(node => node.id === id);
    if (!node) return;
    setSelectedId(id);
    setBlockTrail(current => {
      const ids = current.key === key ? current.ids : [];
      // A breadcrumb returns to that visit; revisiting a block can record a loop.
      return { key, ids: breadcrumbIndex !== undefined ? ids.slice(0, breadcrumbIndex + 1)
        : ids[ids.length - 1] === id ? ids : [...ids, id] };
    });
    if (canNavigate && node.data.node.location) onReveal(node.data.node.location, openPanel);
    if (breadcrumbIndex !== undefined && instance) {
      const measured = instance.getNode(id);
      const position = measured?.positionAbsolute ?? measured?.position;
      if (position) void instance.setCenter(position.x + (measured?.width ?? 260) / 2 + rightInset / (2 * instance.getZoom()),
        position.y + (measured?.height ?? 80) / 2, { zoom: instance.getZoom(), duration: 200 });
    }
  };

  if (!methodId) return <div className="execution-empty">Select a method to see its execution flow.</div>;
  if (pending) return <div className="execution-empty" role="status">Waiting for edits to be analyzed…</div>;
  if (current?.error) return <div className="execution-empty" role="alert">{current.error}<button onClick={() => setRetry(value => value + 1)}>Retry</button></div>;
  if (!result) return <div className="execution-empty" role="status">Loading execution flow…</div>;
  if (!result.flow) return <div className="execution-empty">Refresh analysis to generate this method’s execution flow.
    <button disabled={refreshing} onClick={() => { void refresh(); }}>{refreshing ? "Refreshing…" : "Refresh analysis"}</button>
  </div>;
  if (!graph) return <div className="execution-empty">{result.flow.message ?? "Execution flow is unavailable for this method."}</div>;
  return <div className="execution-view" ref={container}>
    <div className="execution-notice" role="status">{canNavigate
      ? "Static control flow · Click a block to select it · Double-click to toggle code"
      : "Waiting for source and analysis to match · Code navigation is paused"}
      {result.flow.message && <div>{result.flow.message}</div>}
    </div>
    <div className="execution-canvas" {...controlPan}>
      <ReactFlow key={`${projectId}:${methodId}:${revision}`} nodes={graph.nodes.map(node => ({ ...node, selected: node.id === selectedId }))}
        edges={graph.edges} nodeTypes={nodeTypes} edgeTypes={edgeTypes}
        onInit={instance => {
          setInstance(instance);
          const entry = graph.nodes.find(node => node.data.node.kind === "entry") ?? graph.nodes[0];
          if (entry) void instance.setViewport(executionStartViewport(entry.position,
            Number(entry.style?.height ?? 69), container.current?.clientHeight ?? 600));
        }}
        minZoom={0.05} maxZoom={2} nodesConnectable={false} nodesDraggable={false} elevateNodesOnSelect={false}
        panOnDrag panActivationKeyCode={null} zoomOnDoubleClick={false}
        onNodeClick={(event, node) => {
          if (event.detail < 2) panelBeforeClick.current = editorOpen;
          if (clickTimer.current) clearTimeout(clickTimer.current);
          // Wait for a possible double click before revealing source and moving the camera.
          clickTimer.current = setTimeout(() => selectBlock(node.id, undefined, false), 250);
        }} onNodeDoubleClick={(_event, node) => {
          if (clickTimer.current) clearTimeout(clickTimer.current);
          selectBlock(node.id, undefined, false);
          onEditorOpenChange?.(!panelBeforeClick.current);
        }} onPaneClick={() => setSelectedId(null)}>
        <Background color="var(--graph-grid)" gap={20} />
        <Controls showInteractive={false} />
      </ReactFlow>
    </div>
    <nav className="execution-block-breadcrumbs" aria-label="Execution block traversal" style={{ right: rightInset + 16 }}>
      {trail.length ? trail.map((id, index) => {
        const node = graph.nodes.find(node => node.id === id)?.data.node;
        return <button key={`${index}:${id}`} title={node?.label} type="button"
          aria-current={index === trail.length - 1 ? "location" : undefined}
          onClick={() => selectBlock(id, index)}>{node?.kind}: {node?.label}</button>;
      }) : <span>Select a block to start its trail</span>}
    </nav>
  </div>;
}
