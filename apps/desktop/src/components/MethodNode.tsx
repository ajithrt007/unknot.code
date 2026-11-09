// React Flow custom node for a single method. Pure presentation: receives
// `data` from the adapter and renders.

import { memo } from "react";
import { Handle, Position, type NodeProps } from "reactflow";
import type { MethodNodeData } from "../graph/adapter";
import { methodLabel } from "../domain/method";
import { METHOD_CARD_WIDTH } from "../graph/positioning";
import { MarqueeLabel } from "./MarqueeLabel";

const ROLE_CLASS: Record<MethodNodeData["role"], string> = {
  default: "method-node",
  selected: "method-node method-node--selected",
  caller: "method-node method-node--caller",
  callee: "method-node method-node--callee",
};

function MethodNodeView({ data }: NodeProps<MethodNodeData>) {
  return (
    <div style={{ width: METHOD_CARD_WIDTH }} data-testid="method-node" data-method-id={data.method.id} className={`${ROLE_CLASS[data.role]}${data.diffChange ? ` method-node--${data.diffChange}` : ""}${data.affected ? " method-node--affected" : ""}`}>
      <Handle
        type="target"
        position={Position.Left}
        className="method-node__handle"
      />
      <div className="method-node__type" style={{ borderLeft: `3px solid ${data.classColor}`, paddingLeft: 6 }}><MarqueeLabel text={data.method.containing_type} /></div>
      <div className="method-node__name"><MarqueeLabel text={methodLabel(data.method)} /></div>
      {data.diffChange && <span className={`method-diff-badge diff-${data.diffChange}`}>{data.diffChange}</span>}
      {data.affected && <span className="method-diff-badge method-diff-badge--affected" title="Calls a changed method, directly or indirectly">Affected caller</span>}
      <Handle
        type="source"
        position={Position.Right}
        className="method-node__handle"
      />
    </div>
  );
}

export const MethodNode = memo(MethodNodeView);
