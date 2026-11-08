import { BaseEdge, type EdgeProps } from "reactflow";
import { renderEdgeRoute, type Point } from "../graph/positioning";

// The layout reserves these bends so long and returning edges avoid cards.
export function LayeredEdge({ id, data, sourceX, sourceY, targetX, targetY, style, markerEnd, label, labelStyle, labelBgStyle }: EdgeProps<{ points?: Point[] }>) {
  const route = renderEdgeRoute(data?.points, { x: sourceX, y: sourceY }, { x: targetX, y: targetY });
  if (!route) return null;
  return <BaseEdge id={id} path={route.path} style={style} markerEnd={markerEnd}
    label={label} labelX={route.label.x} labelY={route.label.y} labelStyle={labelStyle} labelBgStyle={labelBgStyle} />;
}
