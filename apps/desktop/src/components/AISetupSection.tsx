import type { AISetupState } from "../domain/method";

const storage = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(2)} GiB`;
const transferred = (bytes: number) => bytes < 1024 ** 3 ? `${(bytes / 1024 ** 2).toFixed(1)} MiB` : storage(bytes);
const labels: Record<AISetupState["status"], string> = {
  disabled: "AI features are off.", checking: "Checking AI files and available storage…",
  downloading: "Downloading", verifying: "Verifying downloaded files…", extracting: "Installing llama.cpp…",
  ready: "Local AI is ready.", stopping: "Stopping local AI…", removing: "Stopping local AI and clearing downloaded files…", error: "AI setup needs attention.",
};

export function AISetupSection({ state, error, retry }: {
  state: AISetupState | null;
  error: string | null;
  retry: () => Promise<void>;
}) {
  if (!state) return <div className="ai-setup" role={error ? "alert" : "status"}>{error ?? "Checking storage requirements…"}</div>;
  const downloading = state.status === "downloading";
  const busy = ["checking", "verifying", "extracting", "stopping", "removing"].includes(state.status);
  const percent = state.total_bytes ? Math.min(100, state.received_bytes / state.total_bytes * 100) : null;
  return <div className="ai-setup" aria-label="Local AI setup">
    <dl className="ai-setup__storage">
      <div><dt>Estimated AI files</dt><dd>{storage(state.installed_bytes)}</dd></div>
      <div><dt>Additional free space needed</dt><dd>{storage(state.required_free_bytes)}</dd></div>
      <div><dt>Available on installation drive</dt><dd>{state.available_bytes === null ? "Unavailable" : storage(state.available_bytes)}</dd></div>
    </dl>
    <p className="ai-setup__note">Additional space includes temporary installation files and 256 MiB of headroom. Downloads start only when enough disk space is available.</p>
    <div aria-live="polite" aria-atomic="true">
      <p role="status">{downloading ? `Downloading ${state.component === "runtime" ? "llama.cpp" : "Qwen2.5-Coder 1.5B Q4_K_M"}…` : labels[state.status]}</p>
      {(downloading || busy) && <progress className="ai-setup__progress" aria-label={downloading ? "AI download progress" : labels[state.status]}
        max={100} value={downloading && percent !== null ? percent : undefined} />}
      {downloading && <p className="ai-setup__transfer">{percent === null ? "" : `${percent.toFixed(0)}% · `}{transferred(state.received_bytes)}
        {state.total_bytes === null ? " downloaded" : ` / ${transferred(state.total_bytes)}`}</p>}
    </div>
    {(state.error || error) && <p className="local-explanation-error" role="alert">{error ?? state.error}</p>}
    {state.status === "error" && <button className="settings-action-button" onClick={() => { void retry(); }}>
      {state.enabled ? "Retry setup" : "Retry"}
    </button>}
  </div>;
}
