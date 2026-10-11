import { useUpdater } from "../updater/useUpdater";

/**
 * Main-process update state: installed builds check/download in the background;
 * installation requires the explicit Restart action.
 * Rendered inside the projects screen; unobtrusive by design.
 */
export function UpdateSection() {
  const {
    appVersion,
    status,
    update,
    progress,
    error,
    message,
    checkForUpdates,
    downloadAndInstall,
    restartNow,
  } = useUpdater(true);

  return (
    <div className="update-section" aria-label="Application updates">
      <div className="update-section__row">
        <span className="update-section__version">Version {appVersion || "…"}</span>
        {(status === "idle" || status === "up-to-date" || status === "error") && (
          <button
            type="button"
            className="update-section__button"
            onClick={() => void checkForUpdates()}
          >
            Check for updates
          </button>
        )}
      </div>

      {status === "disabled" && <p className="update-section__note">{message}</p>}

      {status === "checking" && (
        <p role="status" className="update-section__note">
          Checking for updates…
        </p>
      )}

      {status === "up-to-date" && (
        <p role="status" className="update-section__note">
          You&apos;re up to date.
        </p>
      )}

      {status === "available" && update && (
        <div className="update-section__available">
          <p role="status">
            Version {update.version} is available.
          </p>
          {update.body && (
            <details className="update-section__notes">
              <summary>Release notes</summary>
              <pre>{update.body}</pre>
            </details>
          )}
          <button
            type="button"
            className="update-section__button update-section__button--primary"
            onClick={() => void downloadAndInstall()}
          >
            Update now
          </button>
        </div>
      )}

      {status === "downloading" && (
        <div className="update-section__download">
          <p role="status">Downloading update…</p>
          <div
            className="load-terminal__bar"
            aria-label={`Download progress ${progress ?? 0}%`}
          >
            <div
              className="load-terminal__fill"
              style={{ width: `${progress ?? 0}%` }}
            />
          </div>
          <p className="update-section__note">{progress ?? 0}%</p>
        </div>
      )}

      {status === "downloaded" && (
        <div className="update-section__available">
          <p role="status">Update downloaded and ready to install.</p>
          <button
            type="button"
            className="update-section__button update-section__button--primary"
            onClick={() => void restartNow()}
          >
            Restart now
          </button>
        </div>
      )}

      {status === "error" && error && (
        <p role="alert" className="update-section__error">
          Update check failed: {error}
        </p>
      )}
    </div>
  );
}
