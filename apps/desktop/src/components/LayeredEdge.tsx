import { BaseEdge, type EdgeProps } from "reactflow";
import type { Point } from "../graph/layout";

// The layout reserves these bends so long and returning edges avoid cards.
export function LayeredEdge({ id, data, sourceX, sourceY, targetX, targetY, style, markerEnd, label, labelStyle, labelBgStyle }: EdgeProps<{ points?: Point[] }>) {
  const points = data?.points?.map(p => ({ ...p })) ?? [];
  if (points.length < 2) return null;
  // Use the actual handle centres once React Flow has measured the cards.
  points[0] = { x: sourceX, y: sourceY };
  points[points.length - 1] = { x: targetX, y: targetY };
  if (points.length > 2) {
    points[1].y = sourceY;
    points[points.length - 2].y = targetY;
  }
  const path = points.map((p, i) => `${i ? "L" : "M"} ${p.x} ${p.y}`).join(" ");
  const middle = points[Math.floor(points.length / 2)];
  return <BaseEdge id={id} path={path} style={style} markerEnd={markerEnd}
    label={label} labelX={middle.x} labelY={middle.y} labelStyle={labelStyle} labelBgStyle={labelBgStyle} />;
}
