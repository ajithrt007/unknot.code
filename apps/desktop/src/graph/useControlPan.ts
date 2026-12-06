import { useEffect, useRef, type MouseEvent } from "react";
import type { ReactFlowInstance, Viewport } from "reactflow";

type Point = { x: number; y: number };
const deadZone = 6;
const speedPerPixel = 3; // Pixels per second for each pixel away from the anchor.
const restDelay = 100; // Allow for the interval between mouse events.

/** Control arms an anchor; displacement controls pan velocity, not pan distance. */
export function useControlPan(instance: ReactFlowInstance | null, onPan?: () => void) {
  const pointer = useRef<Point | null>(null);
  const anchor = useRef<Point | null>(null);
  const destination = useRef<Viewport | null>(null);
  const frame = useRef<number | null>(null);
  const lastFrame = useRef(0);
  const lastMotion = useRef(0);

  const rest = () => {
    if (frame.current !== null) window.cancelAnimationFrame(frame.current);
    frame.current = null;
    destination.current = null;
  };
  const stop = () => { rest(); anchor.current = null; };
  const animate = (now: number) => {
    frame.current = null;
    const origin = anchor.current;
    const current = pointer.current;
    if (!instance || !origin || !current || now - lastMotion.current >= restDelay) {
      rest();
      return;
    }
    const dx = current.x - origin.x;
    const dy = current.y - origin.y;
    const distance = Math.hypot(dx, dy);
    if (distance <= deadZone) { rest(); return; }
    const seconds = Math.min(now - lastFrame.current, 32) / 1000;
    lastFrame.current = now;
    const scale = speedPerPixel * seconds * (distance - deadZone) / distance;
    // Accumulate our destination because React Flow commits viewport updates
    // asynchronously. Speed stays consistent across zoom levels and frame rates.
    const viewport = destination.current ?? instance.getViewport();
    destination.current = { ...viewport, x: viewport.x - dx * scale, y: viewport.y - dy * scale };
    void instance.setViewport(destination.current);
    frame.current = window.requestAnimationFrame(animate);
  };

  useEffect(() => {
    stop();
    const press = (event: KeyboardEvent) => {
      if (event.key === "Control" && !event.repeat) {
        stop();
        anchor.current = pointer.current;
      }
    };
    const release = (event: KeyboardEvent) => { if (event.key === "Control") stop(); };
    const blur = () => { stop(); pointer.current = null; };
    window.addEventListener("keydown", press);
    window.addEventListener("keyup", release);
    window.addEventListener("blur", blur);
    return () => {
      stop();
      window.removeEventListener("keydown", press);
      window.removeEventListener("keyup", release);
      window.removeEventListener("blur", blur);
    };
  }, [instance]);

  return {
    onMouseEnter: (event: MouseEvent) => {
      pointer.current = { x: event.clientX, y: event.clientY };
      if (event.ctrlKey) anchor.current = pointer.current;
    },
    onMouseLeave: () => { stop(); pointer.current = null; },
    onWheelCapture: stop,
    onMouseMoveCapture: (event: MouseEvent) => {
      const previous = pointer.current;
      const current = { x: event.clientX, y: event.clientY };
      pointer.current = current;
      if (!event.ctrlKey) { stop(); return; }
      if (!anchor.current) anchor.current = previous ?? current;
      if (!previous || (previous.x === current.x && previous.y === current.y)) return;
      if (Math.hypot(current.x - anchor.current.x, current.y - anchor.current.y) <= deadZone) {
        rest();
        return;
      }
      lastMotion.current = performance.now();
      if (instance && frame.current === null) {
        onPan?.();
        lastFrame.current = lastMotion.current;
        frame.current = window.requestAnimationFrame(animate);
      }
    },
  };
}
