import { UpdateSection } from "./UpdateSection";

export function SettingsScreen({ aiEnabled, loading, saving, error, onSetAIEnabled }: {
  aiEnabled: boolean;
  loading: boolean;
  saving: boolean;
  error: string | null;
  onSetAIEnabled: (enabled: boolean) => Promise<void>;
}) {
  return <main className="settings-screen">
    <div className="settings-screen__content">
      <h1>Settings</h1>
      <section className="settings-section" aria-labelledby="ai-settings-heading">
        <h2 id="ai-settings-heading">AI features <span>Experimental</span></h2>
        <div className="settings-row">
          <div>
            <h3 id="ai-toggle-label">Enable AI features</h3>
            <p id="ai-toggle-description">Get short explanations for selected methods and highlighted code using your local model.</p>
          </div>
          <div className="settings-toggle-control">
            <span aria-hidden="true">{aiEnabled ? "On" : "Off"}</span>
            <button type="button" role="switch" aria-checked={aiEnabled}
              aria-labelledby="ai-toggle-label" aria-describedby="ai-toggle-description"
              className={`settings-toggle${aiEnabled ? " settings-toggle--on" : ""}`}
              disabled={loading || saving} onClick={() => { void onSetAIEnabled(!aiEnabled); }}>
              <span />
            </button>
          </div>
        </div>
        <div className="settings-status" aria-live="polite">
          {error ? <p className="local-explanation-error">{error}</p> : saving ? <p>Saving…</p> : null}
        </div>
      </section>
      <section className="settings-section settings-section--updates" aria-labelledby="update-settings-heading">
        <h2 id="update-settings-heading">Application updates</h2>
        <UpdateSection />
      </section>
    </div>
  </main>;
}
