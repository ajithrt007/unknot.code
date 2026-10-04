import { useLayoutEffect, useRef } from "react";
import type { BreadcrumbEntry } from "../workspace/breadcrumbs";

export function TraversalBreadcrumbs({ trail, onPick }: {
  trail: BreadcrumbEntry[];
  onPick: (id: string, index: number) => void;
}) {
  const container = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const element = container.current;
    if (element) element.scrollLeft = element.scrollWidth;
  }, [trail]);

  return <nav className="traversal-breadcrumbs" aria-label="Node traversal" ref={container}>
    {trail.length ? <ol>
      {trail.map((crumb, index) => <li key={`${index}:${crumb.id}`}>
        {index > 0 && <svg className="traversal-breadcrumbs__separator" width="12" height="12" viewBox="0 0 16 16"
          fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true" focusable="false">
          <path d="m6 4 4 4-4 4" />
        </svg>}
        <button type="button" title={crumb.fullyQualifiedName}
          aria-current={index === trail.length - 1 ? "location" : undefined}
          onClick={() => onPick(crumb.id, index)}>{crumb.displayName}</button>
      </li>)}
    </ol> : <span className="traversal-breadcrumbs__empty">No node selected</span>}
  </nav>;
}
