import { useEffect, useId, useRef, useState } from "react";
import type { GitBranch, GitContext } from "../domain/method";
import { backend } from "../api/client";

function BranchSelect({ label, branches, value, disabled, onChange, autoFocus = false }: {
  label: string; branches: GitBranch[]; value: string; disabled: boolean; autoFocus?: boolean; onChange: (ref: string) => void;
}) {
  const [search, setSearch] = useState("");
  const id = useId();
  const filtered = branches.filter(b => `${b.group}/${b.name}`.toLowerCase().includes(search.toLowerCase()));
  const selected = branches.find(b => b.ref === value);
  // Retain the selected row while filtering so a browser never selects a branch for us.
  const options = selected && !filtered.includes(selected) ? [selected, ...filtered] : filtered;
  const groups = [...new Set(options.map(b => b.group))].sort((a, b) => a === "Local" ? -1 : b === "Local" ? 1 : a.localeCompare(b));
  return <div className="branch-field">
    <label htmlFor={id}>{label}</label>
    <input aria-label={`Search ${label.toLowerCase()}`} placeholder="Filter branches…" value={search} disabled={disabled}
      autoFocus={autoFocus} onChange={event => setSearch(event.target.value)} />
    <select id={id} value={value} disabled={disabled} onChange={event => onChange(event.target.value)}>
      <option value="">{label === "Current branch" ? "Detached HEAD" : "Choose a branch…"}</option>
      {value && !selected && <option value={value} disabled>{label === "Current branch" ? value.replace("refs/heads/", "") + " (no commits)" : "Unavailable branch"}</option>}
      {groups.map(group => <optgroup key={group} label={group}>
        {options.filter(b => b.group === group).map(b => <option value={b.ref} key={b.ref}>{b.name}</option>)}
      </optgroup>)}
    </select>
    {!filtered.length && <small>No matching branches</small>}
  </div>;
}
export function BranchControls({ projectId, context, target, needsTarget, busy, onTarget, onCheckout }: {
  projectId: string; context: GitContext; target: string; needsTarget: boolean; busy: boolean;
  onTarget: (ref: string) => void; onCheckout: (ref: string) => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [branches, setBranches] = useState(context.branches);
  const [error, setError] = useState<string | null>(null);
  const [switching, setSwitching] = useState(false);
  const container = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const id = useId();
  const close = () => { setOpen(false); button.current?.focus(); };
  useEffect(() => { setBranches(context.branches); }, [context.branches]);
  useEffect(() => { if (needsTarget) setOpen(true); }, [needsTarget]);
  useEffect(() => {
    if (!open) return;
    let live = true;
    void backend.getGitContext(projectId).then(ctx => { if (live && ctx) setBranches(ctx.branches); }).catch(e => { if (live) setError(String(e)); });
    const outside = (event: PointerEvent) => { if (!container.current?.contains(event.target as Node)) setOpen(false); };
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") { event.stopPropagation(); close(); } };
    document.addEventListener("pointerdown", outside); document.addEventListener("keydown", escape);
    return () => { live = false; document.removeEventListener("pointerdown", outside); document.removeEventListener("keydown", escape); };
  }, [open, projectId]);
  const checkout = async (ref: string) => {
    if (!ref) return;
    setError(null); setSwitching(true);
    try { await onCheckout(ref); } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setSwitching(false); }
  };
  const label = context.branch ?? `Detached · ${context.head?.slice(0, 8) ?? "unborn"}`;
  return <div className="branch-controls" ref={container}>
    <button ref={button} type="button" className="branch-button" title={`${label}\n${context.root}`} aria-haspopup="dialog"
      aria-expanded={open} aria-controls={id} onClick={() => setOpen(value => !value)}>
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
        <circle cx="6" cy="5" r="3"/><circle cx="6" cy="19" r="3"/><circle cx="18" cy="5" r="3"/><path d="M6 8v8m12-8c0 6-12 2-12 8"/>
      </svg><span>{label}</span><span aria-hidden="true">▾</span>
    </button>
    {open && <div className="branch-popover" role="dialog" aria-label="Branches" id={id}>
      <div className="branch-heading"><strong>Branches</strong><button type="button" aria-label="Close branches" onClick={close}>×</button></div>
      <BranchSelect label="Current branch" value={context.branch ? `refs/heads/${context.branch}` : ""} branches={branches}
        disabled={busy || switching} onChange={ref => { void checkout(ref); }} autoFocus={!needsTarget} />
      <BranchSelect label="Compare against" value={target} branches={branches} disabled={busy || switching} onChange={onTarget} autoFocus={needsTarget} />
      <small>Changing “Compare against” does not switch branches. Remote branches use their existing local tracking branch, or create one.</small>
      {(busy || switching) && <p role="status">{switching ? "Switching branch…" : "Updating after branch switch…"}</p>}
      {error && <p className="branch-error" role="alert">{error}</p>}
    </div>}
  </div>;
}
