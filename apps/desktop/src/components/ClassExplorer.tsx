import { useEffect, useState } from "react";
import { backend } from "../api/client";
import type { MethodNode } from "../domain/method";

export function ClassExplorer({ projectId, revision, selectedId, onSelect }: {
  projectId: string; revision: string; selectedId: string | null; onSelect: (id: string) => void;
}) {
  const [query, setQuery] = useState("");
  const [classes, setClasses] = useState<{ id: string; name: string; count: number }[]>([]);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [methods, setMethods] = useState<Record<string, MethodNode[]>>({});
  const [matches, setMatches] = useState<MethodNode[]>([]);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    setMethods({}); setError(null);
    void backend.listClasses(projectId).then(result => { if (!cancelled) setClasses(result); }).catch(error => { if (!cancelled) setError(String(error)); });
    return () => { cancelled = true; };
  }, [projectId, revision]);
  useEffect(() => {
    let cancelled = false;
    // Only expanded classes fetch their declarations; no full graph transfer.
    for (const id of expanded) {
      void backend.listClassMethods(projectId, id).then(result => {
        if (!cancelled) setMethods(current => ({ ...current, [id]: result }));
      }).catch(error => { if (!cancelled) setError(String(error)); });
    }
    return () => { cancelled = true; };
  }, [projectId, revision, expanded]);
  useEffect(() => {
    let cancelled = false;
    const timer = window.setTimeout(() => {
      if (!query.trim()) { setMatches([]); return; }
      void backend.searchSymbols(projectId, query.trim()).then(result => { if (!cancelled) setMatches(result); }).catch(error => { if (!cancelled) setError(String(error)); });
    }, 150);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [projectId, revision, query]);
  const row = (method: MethodNode) => <button key={method.id} title={method.fully_qualified_name}
    className={`class-tree__method ${selectedId === method.id ? "class-tree__method--selected" : ""}`}
    onClick={() => onSelect(method.id)}>{method.display_name}</button>;
  return <aside className="class-explorer">
    <div className="explorer-title">EXPLORER</div>
    <input className="explorer-search" value={query} onChange={event => setQuery(event.target.value)} placeholder="Search classes and methods" />
    {error && <p className="explorer-empty">{error}</p>}
    <div className="class-tree">
      {query.trim() ? matches.map(row) : classes.map(cls => <div key={cls.id} className="class-tree__class">
        <button className="class-tree__class-row" title={cls.id} onClick={() => setExpanded(current => {
          const next = new Set(current); next.has(cls.id) ? next.delete(cls.id) : next.add(cls.id); return next;
        })}><span className="class-tree__chevron">{expanded.has(cls.id) ? "⌄" : "›"}</span>{cls.name} ({cls.count})</button>
        {expanded.has(cls.id) && (methods[cls.id] ? methods[cls.id].map(row) : <p className="explorer-empty">Loading…</p>)}
      </div>)}
      {query.trim() && !matches.length && <p className="explorer-empty">No matching names.</p>}
    </div>
  </aside>;
}
