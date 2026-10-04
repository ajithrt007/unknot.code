import { useEffect, useRef } from "react";
import type { Panel } from "../workspace/panelLayout";

export function PanelDivider({ panel, width, min, max, onResize, onCommit, onCancel }: {
  panel: Panel;
  width: number;
  min: number;
  max: number;
  onResize: (width: number) => void;
  onCommit: (width: number) => void;
  onCancel: () => void;
}) {
  const drag = useRef<{
    pointerId: number;
    element: HTMLDivElement;
    startX: number;
    startWidth: number;
    userSelect: string;
    cursor: string;
  } | null>(null);
  const clamp = (value: number) => Math.min(max, Math.max(min, value));
  const cleanup = () => {
    const current = drag.current;
    if (!current) return;
    drag.current = null;
    document.body.style.userSelect = current.userSelect;
    document.body.style.cursor = current.cursor;
    if (current.element.hasPointerCapture(current.pointerId)) {
      current.element.releasePointerCapture(current.pointerId);
    }
  };
  useEffect(() => cleanup, []);

  return <div
    className={`panel-divider panel-divider--${panel}`}
    role="separator"
    tabIndex={0}
    aria-label={`Resize ${panel === "explorer" ? "explorer" : "code editor"}`}
    aria-orientation="vertical"
    aria-controls={`${panel}-panel`}
    aria-valuemin={Math.round(min)}
    aria-valuemax={Math.round(max)}
    aria-valuenow={Math.round(width)}
    aria-valuetext={`${Math.round(width)} pixels`}
    onPointerDown={event => {
      if (event.button !== 0 || !event.isPrimary || drag.current) return;
      event.preventDefault();
      event.currentTarget.focus();
      event.currentTarget.setPointerCapture(event.pointerId);
      drag.current = {
        pointerId: event.pointerId, element: event.currentTarget,
        startX: event.clientX, startWidth: width,
        userSelect: document.body.style.userSelect, cursor: document.body.style.cursor,
      };
      document.body.style.userSelect = "none";
      document.body.style.cursor = "col-resize";
    }}
    onPointerMove={event => {
      const current = drag.current;
      if (!current || event.pointerId !== current.pointerId) return;
      const delta = (event.clientX - current.startX) * (panel === "explorer" ? 1 : -1);
      onResize(clamp(current.startWidth + delta));
    }}
    onPointerUp={event => {
      const current = drag.current;
      if (!current || event.pointerId !== current.pointerId) return;
      const delta = (event.clientX - current.startX) * (panel === "explorer" ? 1 : -1);
      const finalWidth = clamp(current.startWidth + delta);
      cleanup();
      if (Math.abs(finalWidth - current.startWidth) > 0.001) onCommit(finalWidth);
      else onCancel();
    }}
    onPointerCancel={() => { cleanup(); onCancel(); }}
    onLostPointerCapture={() => {
      if (drag.current) { cleanup(); onCancel(); }
    }}
    onKeyDown={event => {
      if (event.key === "Escape" && drag.current) {
        event.preventDefault(); cleanup(); onCancel(); return;
      }
      if (drag.current || !["ArrowLeft", "ArrowRight"].includes(event.key)) return;
      event.preventDefault();
      const delta = (event.key === "ArrowRight" ? 10 : -10) * (panel === "explorer" ? 1 : -1);
      const nextWidth = clamp(width + delta);
      if (nextWidth !== width) onCommit(nextWidth);
    }}
  />;
}
