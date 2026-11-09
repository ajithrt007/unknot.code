# Playwright Electron tests

From `apps/desktop`:

- `bun run test:e2e --headed`: prepare analyzers, native binding and app builds, then watch the real Electron tests.
- `bun run test:e2e --headless`: prepare and run without visible app windows (the default).
- `bun run test:e2e:run --headed` or `--headless`: reuse prepared builds.
- `bun run test:e2e:run --grep "semantic"`: run selected cases.
- `bun run test:e2e:debug navigation.spec.ts`: interactive inspection.
- `bun run test:e2e:report`: open the last HTML report.
- `bun run test:e2e:ai`: optional real local inference. Set `UNKNOT_E2E_AI_ASSETS`
  to a dedicated provisioned asset directory containing `runtime/installation.json`
  and the configured model. Assets are copied to a disposable profile.
  Missing assets fail preflight; the deterministic suite downloads no models.

No global Playwright installation or browser download is needed. Requirements:
Bun, Node 22+, Git, Bash (Git Bash on Windows), .NET SDK 10. The existing lower-level
tests also need SDK 8. On Linux use `xvfb-run -a bun run test:e2e:run --headless`.

Headless means a real Electron BrowserWindow with `show: false` and background
throttling disabled. Electron still needs a display server on Linux, supplied by
Xvfb in CI. CI always forces hidden windows, even if a headed flag is supplied.
Headed mode shows the same app and uses the same test cases.

## Isolation and coverage

Each case owns a private profile, SQLite database, C# projects and Git repositories.
Remote tests use local bare repositories and worktrees. No branch in this checkout
is switched. SDK-only fixtures restore without a public package feed.

The renderer, preload, IPC, graph service, SQLite, analyzer and watchers are real.
A non-shipped launcher controls only AI services, updater events and native
file-picker results. Existing service tests cover real transfers, hashes,
extraction and inference scheduling. Native picker operation and signed installer
replacement remain release checks. Draft/save internals stay in lower-level tests
because the editor is read-only.

Specs cover project opening/recents/tabs; explorer/search/semantic navigation;
pan/zoom/panels; saved edits and recovery; branch switching and worktrees; both diff
baselines and historical source; execution flow; AI/update states and cancellation;
and shutdown. Appearance tests also cover fixed card sizes, scrolling signatures,
selection colours, execution block breadcrumbs and double-click panel toggling.

Actions under test use visible controls (including in hidden-window mode), keyboard
and mouse input. Main-process observers inspect readiness, revisions, cancellation
and cleanup without replacing renderer APIs or performing the UI action under test.
Avoid forced clicks and sleeps. The code panel overlays the graph; hide it through
the toggle before clicking a covered node.

## Results

HTML: `playwright-report/index.html`. JUnit: `test-results/junit.xml`.
Failure screenshots, traces, visible UI and Electron/analyzer/index/comparison logs
are in `test-results/artifacts/`. Use `UNKNOT_E2E_LOG=1` for live event/watcher logs.
One worker owns Electron. All deterministic specs run on all four CI platforms;
one diagnostic retry is allowed but flaky results fail the job.
