import { useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { GraphView as DesktopGraphView } from "../../../desktop/src/components/GraphView";
import { graphColorVariables } from "../../../desktop/src/graph/colors";
import type { MethodGraph, MethodNode } from "../../../desktop/src/domain/method";
import type { CallGraph, GraphMessage, HostMessage } from "../protocol";
import "reactflow/dist/style.css";
import "../../../desktop/src/components/graph.css";
import "./graph.css";

declare function acquireVsCodeApi(): {
  postMessage(message: GraphMessage): void;
  setState(state: { uri: string }): void;
};

const host = acquireVsCodeApi();

function toDesktopGraph(graph: CallGraph): MethodGraph {
  const methods = Object.fromEntries(graph.nodes.map(node => {
    const method: MethodNode = {
      id: node.id,
      name: node.name,
      arguments: "",
      signature: node.name,
      fully_qualified_name: node.name,
      display_name: node.name,
      containing_type: node.detail || node.file,
      file_path: node.file,
      location: {
        file_path: node.file,
        start_line: node.range[0][0] + 1,
        start_column: node.range[0][1] + 1,
        end_line: node.range[1][0] + 1,
        end_column: node.range[1][1] + 1,
      },
    };
    return [node.id, method];
  }));
  return { methods, edges: graph.edges.map(edge => ({ source: edge.source, target: edge.target, kind: "calls" })) };
}

function GraphView() {
  const [message, setMessage] = useState<HostMessage>({ type: "loading" });
  const graph = useMemo(() => message.type === "graph" ? toDesktopGraph(message.graph) : null, [message]);

  useEffect(() => {
    const receive = (event: MessageEvent<HostMessage>) => {
      const next = event.data;
      setMessage(previous => next.type === "loading" && previous.type === "graph" ? { ...previous, pending: true } : next);
    };
    window.addEventListener("message", receive);
    host.postMessage({ type: "ready" });
    return () => window.removeEventListener("message", receive);
  }, []);

  return (
    <main className="graph" style={graphColorVariables}>
      {message.type === "graph" && graph ? (
        <>
          <div className={`graph-canvas${message.pending ? " graph-canvas--pending" : ""}`}>
            <DesktopGraphView
              projectId="vscode"
              graph={graph}
              selectedId={message.graph.focusId}
              onSelect={id => { if (id && !message.pending) host.postMessage({ type: "openNode", id }); }}
              focusRequest={null}
              onPan={() => host.postMessage({ type: "pan" })}
            />
          </div>
          <div className="graph-actions">
            <span role="status">{message.pending ? "Updating…" : message.notice ?? (message.graph.limited ? "Graph limit reached" : "")}</span>
            {message.notice && <button disabled={message.pending} onClick={() => host.postMessage({ type: "retry" })}>Try again</button>}
          </div>
        </>
      ) : (
        <div className="graph-status" role="status">
          <p>{message.type === "status" ? message.text : "Loading calls…"}</p>
          {message.type === "status" && <button onClick={() => host.postMessage({ type: "retry" })}>Try again</button>}
        </div>
      )}
    </main>
  );
}

const root = document.getElementById("root")!;
host.setState({ uri: root.dataset.source! });
createRoot(root).render(<GraphView />);
