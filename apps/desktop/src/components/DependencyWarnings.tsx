import type { AnalysisWarning } from "../domain/method";

export function DependencyWarnings({ current = [], baseline = [] }: {
  current?: AnalysisWarning[]; baseline?: AnalysisWarning[];
}) {
  const warnings = [
    ...current.map(warning => ({ ...warning, source: "Current code" })),
    ...baseline.map(warning => ({ ...warning, source: "Baseline" })),
  ];
  if (!warnings.length) return null;
  return <details className="dependency-warnings">
    <summary>Dependency warnings ({warnings.length})</summary>
    <p>Analysis completed. These package warnings still need attention.</p>
    <ul>{warnings.map(warning => <li key={JSON.stringify(warning)} title={warning.file_path}>
      <strong>{warning.source} · {warning.code}</strong>
      <p>{warning.message}</p>
    </li>)}</ul>
  </details>;
}
