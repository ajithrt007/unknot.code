import { useEffect, useRef, useState } from "react";
import { backend } from "../api/client";
import type { MethodNode } from "../domain/method";
import { ClassMethodLoader } from "../workspace/classMethodLoader";

export function ClassExplorer({ projectId, revision, selectedId, onSelect }: {
  projectId: string;
  revision: string;
  selectedId: string | null;
  onSelect: (id: string) => void;
}) {
  const [query, setQuery] = useState("");
  const [classes, setClasses] = useState<{ id: string; name: string; count: number }[]>([]);
  const [loading, setLoading] = useState(true);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [methods, setMethods] = useState<Record<string, MethodNode[]>>({});
  const [methodErrors, setMethodErrors] = useState<Record<string, string>>({});
  const [matches, setMatches] = useState<MethodNode[]>([]);
  const [error, setError] = useState<string | null>(null);
  const loader = useRef<ClassMethodLoader | null>(null);
  const ready = useRef(false);

  useEffect(() => {
    let cancelled = false;
    ready.current = false;
    setClasses([]);
    setMethods({});
    setMethodErrors({});
    setLoading(true);
    setError(null);
    const current = new ClassMethodLoader(
      id => backend.listClassMethods(projectId, id),
      (id, result) => {
        setMethods(methods => ({ ...methods, [id]: result }));
        setMethodErrors(errors => {
          const next = { ...errors };
          delete next[id];
          return next;
        });
      },
      (id, error) => setMethodErrors(errors => ({ ...errors, [id]: String(error) })),
    );
    loader.current = current;
    void backend.listClasses(projectId).then(result => {
      if (cancelled) return;
      ready.current = true;
      setClasses(result);
      setExpanded(ids => new Set(result.filter(cls => ids.has(cls.id)).map(cls => cls.id)));
    }).catch(error => {
      if (!cancelled) setError(String(error));
    }).finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; current.dispose(); };
  }, [projectId, revision]);

  useEffect(() => {
    if (ready.current && !loading) loader.current?.setExpanded(expanded);
  }, [expanded, loading, classes]);

  useEffect(() => {
    let cancelled = false;
    setMatches([]);
    const timer = window.setTimeout(() => {
      if (!query.trim()) return;
      void backend.searchSymbols(projectId, query.trim()).then(result => { if (!cancelled) setMatches(result); }).catch(error => { if (!cancelled) setError(String(error)); });
    }, 150);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [projectId, revision, query]);

  const toggleClass = (id: string) => {
    setMethodErrors(errors => {
      const next = { ...errors };
      delete next[id];
      return next;
    });
    setExpanded(current => {
      const next = new Set(current);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });
  };
  const row = (method: MethodNode) => <button
    key={method.id}
    title={method.fully_qualified_name}
    className={`class-tree__method ${selectedId === method.id ? "class-tree__method--selected" : ""}`}
    onClick={() => onSelect(method.id)}
  >{method.display_name}</button>;
  const actionsDisabled = loading || !classes.length || !!query.trim();

  return <aside className="class-explorer">
    <div className="explorer-title">
      <span>EXPLORER</span>
      <div className="explorer-actions">
        <button type="button" title="Expand all classes" aria-label="Expand all classes" disabled={actionsDisabled}
          onClick={() => setExpanded(new Set(classes.map(cls => cls.id)))}>
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
            strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
            <path d="m7 8 5-5 5 5 M7 16l5 5 5-5" />
          </svg>
        </button>
        <button type="button" title="Collapse all classes" aria-label="Collapse all classes" disabled={actionsDisabled}
          onClick={() => setExpanded(new Set())}>
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
            strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
            <path d="m7 4 5 5 5-5 M7 20l5-5 5 5" />
          </svg>
        </button>
      </div>
    </div>
    <input className="explorer-search" aria-label="Search classes and methods" value={query}
      onChange={event => setQuery(event.target.value)} placeholder="Search classes and methods" />
    {error && <p className="explorer-empty">{error}</p>}
    <div className="class-tree">
      {loading && !query.trim() && <p className="explorer-empty">Loading classes…</p>}
      {query.trim() ? matches.map(row) : classes.map(cls => <div key={cls.id} className="class-tree__class">
        <button className="class-tree__class-row" title={cls.id} aria-expanded={expanded.has(cls.id)}
          onClick={() => toggleClass(cls.id)}>
          <span className="class-tree__chevron">{expanded.has(cls.id) ? "⌄" : "›"}</span>{cls.name} ({cls.count})
        </button>
        {expanded.has(cls.id) && (methods[cls.id] ? methods[cls.id].map(row) :
          <p className="explorer-empty">{methodErrors[cls.id] ? `${methodErrors[cls.id]} — collapse and expand to retry.` : "Loading…"}</p>)}
      </div>)}
      {query.trim() && !matches.length && <p className="explorer-empty">No matching names.</p>}
    </div>
  </aside>;
}
