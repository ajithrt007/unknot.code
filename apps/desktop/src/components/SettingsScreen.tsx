import { UpdateSection } from "./UpdateSection";
import { AISetupSection } from "./AISetupSection";
import { useAISetup } from "../settings/useAISetup";

export function SettingsScreen({ aiEnabled, loading, saving, error, onSetAIEnabled }: {
  aiEnabled: boolean;
  loading: boolean;
  saving: boolean;
  error: string | null;
  onSetAIEnabled: (enabled: boolean) => Promise<void>;
}) {
  const setup = useAISetup();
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
              disabled={loading || saving || setup.clearing} onClick={() => { void onSetAIEnabled(!aiEnabled); }}>
              <span />
            </button>
          </div>
        </div>
        <p className="ai-setup__note">Turning AI off stops the model and keeps downloaded files for next time. Interrupted downloads resume when AI is turned back on.</p>
        <div className="settings-row">
          <div>
            <h3 id="ai-clear-label">Clear local AI files</h3>
            <p id="ai-clear-description">Remove llama.cpp and model weights from this device and turn AI features off. Enabling AI again downloads the files.</p>
          </div>
          <button type="button" className="settings-action-button" aria-describedby="ai-clear-description"
            disabled={loading || saving || setup.clearing} onClick={() => { void setup.clearFiles(); }}>
            {setup.clearing ? "Clearing…" : "Clear files"}
          </button>
        </div>
        <AISetupSection state={setup.state} error={setup.error} retry={setup.retry} />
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
