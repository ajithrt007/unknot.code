# UnKnot Code

An Electron desktop app for exploring C# method calls. React/React Flow renders
the graph, Roslyn analyzes symbols, and SQLite stores the indexed graph locally.

The [VS Code extension](apps/vscode/README.md) shows call graphs beside the native
editor. Its guide covers development, local VSIX installation, and publishing.

## Requirements and development

- Bun and Node.js 22.13 or newer for desktop dependencies and builds.
- .NET **11 SDK** to build all analyzer variants. End users need a compatible
  installed **.NET SDK 8–11**; a runtime alone is insufficient. `global.json`, target
  frameworks and workloads must also be supported by that installation.
- Workers are published with `--self-contained false`: no runtime or SDK bundled.
  SDK 8–9 selects net8/Roslyn 4.14; SDK 10 selects net10 and SDK 11 selects net11, both using Roslyn 5.9. Newer SDKs require an app update.

```sh
./scripts/run-local.sh                         # build, stage, launch development
./scripts/run-local.sh --check-only
./scripts/build-csharp-analyzer.sh osx-arm64     # publish worker variants
./scripts/collect-csharp-analyzer.sh osx-arm64   # stage them for packaging

# From apps/desktop:
bun install
bun run build                                 # renderer type check + Vite
bun run build:electron                        # main + DB worker + migrations
bun run dev                                   # Vite; separate terminal: electron:dev
bun run dist                                  # installer; stage workers first
```

SQLite uses Electron’s built-in `node:sqlite`, with no native addon rebuild.
Published worker bundles and local databases are gitignored.
Each local run saves console output to `logs/run-local/<timestamp>-<pid>.log`
(gitignored), with timestamped step progress, durations, and failure exit codes.

## Branches and diff views

For Git projects, the bottom bar shows the current branch immediately before View.
Click it to switch branches or choose a comparison target. Branches are grouped
by Local and remote name; only references already available locally are listed.
Remote checkout uses or creates a local tracking branch. Switching preserves edits
when Git can carry them safely and refuses overwrites; it never forces or stashes.
All open projects in that checkout reindex after a switch. The current checkout
persists in Git, and each project remembers its comparison target across sessions.

View offers Default, Diff view: Uncommitted changes, Diff view: Compare with branch,
and Code execution flow view. Git controls and both diff modes are hidden outside
Git repositories. Uncommitted compares saved code against HEAD, including staged,
unstaged, and non-ignored untracked source. Branch comparison uses the shared
ancestor with the selected branch and includes saved uncommitted edits.

Diff nodes show added/modified/removed badges and their complete caller chains,
including historical callers of removed methods. Changed methods open a read-only
Git-style code comparison with baseline and saved declarations. Added and removed
methods have an empty side. Affected callers retain the normal source viewer.
Comments and formatting inside methods count; line shifts and line-ending-only
changes do not. Signature changes appear as removal plus addition.

The first comparison analyzes an isolated temporary Git snapshot using the shared
Roslyn worker. Baseline graphs live in SQLite TEMP tables, never the persistent
project index. They are reused while a project stays open, replaced when the
baseline changes, and deleted on project close. SQLite drops the tables when the
connection closes. Exported source folders are removed after analysis. Comparisons
do not checkout, fetch, or modify the working tree. Historical builds that need
unavailable external source or submodules report an error instead of mixing code.

## Graph positioning and colors

`apps/desktop/src/graph/positioning.ts` owns graph geometry: card size estimates,
cycle grouping, dependency columns, row ordering, clearance, edge routes, nested
execution regions, and preserving the selected card on refresh. Components measure
cards and render the returned coordinates. The algorithm includes short comments
at each stage.

`apps/desktop/src/graph/colors.ts` is the graph color config. Diff changes use violet
and affected callers use pink. Added/modified/removed labels remain green/yellow/red;
edges keep Default-view styling. Dependency warnings are hidden in Diff views.

## Architecture and indexing

Electron lazily starts **one app-wide Roslyn child process** and owns its lifetime.
Closing a project does not destroy the worker; quitting shuts it down gracefully,
then kills it after five seconds if necessary. A crash retries the request once.
Each request creates and disposes its own MSBuildWorkspace; no solution cache
survives between requests.

The analyzer discovers projects: an explicit `.sln` or `.csproj`, one top-level
solution in a directory, or all recursive csproj files when there is no solution.
Multiple top-level solutions require an explicit choice. All projects share one
Roslyn Solution with project references, enabling cross-project edges. MSBuild
evaluates dependencies/configuration; Roslyn resolves method symbols and calls.
The indexing context is the first declared target framework, Debug, AnyCPU.

Nodes represent explicit methods/constructors and a synthetic `Program.Main`
entry point for top-level statements. `calls` edges are direct symbol bindings;
`implements` edges bridge source interface methods to concrete source methods;
`dispatches` edges connect MediatR `Send` calls to matching request handlers.
The latter two are static runtime candidates, shown dashed and labelled, not an
execution trace. Recognized typed/`typeof` Microsoft DI registrations narrow
implementation candidates; without them (or with opaque factories), all source
implementations remain possible. Inherited library methods stay excluded. Unknown
request runtime types, reflection, arbitrary containers and open-generic handler
construction are not guessed. MediatR pipeline behavior execution is not modeled.

Every protocol request/event carries `"version": 1` (not the app version).
The worker streams versioned NDJSON node/edge batches over stdout, receives index,
cancel and shutdown commands over stdin, and uses stderr for diagnostics. Electron
awaits SQLite batch acknowledgements to apply stdout backpressure. Stdout must
contain protocol messages only.

Electron's **in-memory** queue runs one request at a time, coalesces changes for
600 ms, prioritizes the active tab, and ages waiting tabs to avoid starvation.
Inactive open tabs still index. Existing `.cs` edits replace their owning projects
and transitive dependents; adds/deletes and build configuration changes trigger
a full index. Solutions with runtime contracts/dispatch refresh all scopes on
edits, since implementation/registration changes can affect backwards dependencies
and remove cached links. Full and incremental indexes first load existing dependencies. Missing package or restore-assets
diagnostics trigger one `dotnet restore` round and a retry with a fresh workspace;
prepared projects skip restore. Other loading failures do not trigger restore.
Assets that load successfully but are silently stale do not trigger restore.
Closing removes the watcher/queued work and cancels running work for that root.

SQLite has only generic `projects`, `nodes`, `edges` application tables. Scope to
revision metadata lives on projects. Batches stage invisibly; a successful, current
request activates affected scopes atomically. Stale, cancelled and failed requests
leave the last good graph untouched. Interrupted staging is cleaned at startup.
All database operations run on a Node worker thread, not Electron's UI thread.

Reopening loads cached roots immediately and requests a full background index to
catch changes made while closed. First opens wait for an initial successful index.
Source reads/writes are asynchronous; saves are serialized per file, carry a
source-version token, and reject changes made since the editor loaded it. Repeated
saves update the replacement span even before Roslyn has reindexed. Unsaved drafts
survive background refreshes and tab switches; selecting another method or closing
the tab asks before discarding them.

## Graph and IPC

Only root methods are loaded initially. Selecting a method queries its **complete
recursive caller chain**, itself and immediate callees. A cycle-safe recursive
SQLite CTE handles traversal in one query; there is no depth/node cap. The renderer
never downloads the full project graph. Explorer classes load their methods only
when expanded. Source search uses indexed method spans; completion suggests method
names from SQLite, not semantic IntelliSense.

Graph commands use `unknotcode:`; experimental explanation commands use
`unknot-code:`. Renderer access is centralized in `src/api/client.ts`.

| Commands | Why they exist |
| --- | --- |
| `list-projects`, `open-project`, `load-project` | Recents, open a path, reopen by app project ID; return cached roots where available. |
| `refresh-project`, `close-project`, `delete-project` | Explicit full reindex, stop a root, delete its persisted registry and graph. |
| `get-root-methods`, `get-focus-graph` | Root overview or the requested caller/callee graph slice. Replaces redundant get-method/get-callers/get-callees. |
| `list-classes`, `list-class-methods`, `search-symbols` | Lazy explorer and name filtering without transferring the full graph. |
| `complete-method-name` | Prefix suggestions while typing in Monaco. |
| `get-method-source`, `save-method-source`, `search-methods` | Live editor reads/saves and indexed source search. |
| `set-active-project` | Queue priority; it does not pause inactive roots. |
| `pick-path`, `open-external`, `app-version` | Native dialog, external links and app metadata. |

Events: `project-load-progress` streams opening logs; `project-index-status` reports
queued/indexing/ready/error and successful revisions. Revisions invalidate focus,
explorer and search results, including on inactive tabs.

## Configuration and trust

The analyzer is resolved from the Electron-supplied resource directory at
`csharp-analyzer/<net8.0|net10.0|net11.0>/`, then the development RID publish directory.
The SDK is discovered through `PATH` and common GUI-install locations.
Local development with SDK 10 builds the net8 and net10 workers; install SDK 11
and rerun the local script to include the net11 worker. Packaging requires SDK 11
and builds all three workers.

Python projects use Python 3.10 or newer without installing project dependencies. The analyzer prefers `.venv` or `venv` in the opened project, then searches for a system interpreter and installed uv-managed Python versions. Set `UNKNOT_CODE_PYTHON` to an executable path to override discovery. Open a Python file or project folder; mixed C# and Python folders are indexed together. Python analysis is static, so dynamic or ambiguous calls are omitted and some execution constructs are reported as unsupported.

Open only trusted repositories: MSBuild evaluation, restore and project tooling
can run repository-controlled build logic. This is not a sandboxed code viewer.

## Verification

```sh
# Repository root: build variants separately (also works without MSBuild node reuse).
dotnet build packages/csharp-analyzer/CSharpAnalyzer.csproj -p:TargetFrameworks=net8.0 --disable-build-servers
dotnet build packages/csharp-analyzer/CSharpAnalyzer.csproj -p:TargetFrameworks=net10.0 --disable-build-servers
dotnet build packages/csharp-analyzer/CSharpAnalyzer.csproj -p:TargetFrameworks=net11.0 --disable-build-servers # requires SDK 11
# apps/desktop:
bun run test
bun run db:check
```

Tests use Node's test runner under Electron for its bundled SQLite runtime. They
exercise staging/rollback, scope replacement, recursive cycles/long chains, queue
coalescing, stale requests, close/cancel/crash handling and real MSBuild/Roslyn
indexing. MSBuild uses local named pipes; restrictive sandboxes must permit them.
Runtime-connection tests cover startup spans, typed DI registrations, explicit
interface implementations, MediatR response/void requests, registration changes,
removed handlers, recursive SQLite traversal and inferred-edge presentation.
`examples/OrderSystem` yields **9 nodes / 7 edges**. `examples/MultiProject` covers
project references, duplicate signatures, multi-targeting and incremental changes.

Implementation phases: worker packaging/protocol → MSBuild solution indexing →
generic revision storage → Electron scheduler/IPC → lazy renderer queries → tests
and documentation. See `electron/`, `packages/csharp-analyzer/`, `src/` and `tests/`.

## Experimental local explanations

UnKnot Code can explain a selected method above its code and explain highlighted
code in a tooltip after the selection remains unchanged for one second. This is
an opt-in local experiment. In the fixed Settings tab, turn on **AI features**
to enable method summaries and selection tooltips. It defaults to off and your
choice is saved between launches. Turning it off hides explanations, cancels
pending work, and stops the local server. Downloaded files stay on disk for reuse.

When enabled, the app automatically downloads missing **llama.cpp b11429** runtime
files and **Qwen2.5-Coder 1.5B Instruct Q4_K_M** weights (about 1.1 GB). Setup runs
in the background and its progress appears in Settings. Settings shows the
estimated installed footprint, additional free disk space required, and available
space before downloading. The free-space requirement includes missing downloads,
runtime extraction, and 256 MiB of headroom. Insufficient or unqueryable space
blocks downloads; free space or correct access to the installation drive, then
choose **Retry setup**. This measures disk storage, not available RAM.

Downloads are pinned and checksum-verified, with platform-specific runtime
libraries kept together. Managed files live under Electron's userData directory
in `ai/`; they are not bundled with installers. Network failures and app shutdown
retain resumable partial downloads, including when AI is turned off. Enabling AI
again reuses completed files and resumes interrupted downloads. To reclaim disk
space, choose **Clear files** beside **Clear local AI files** in Settings. This
turns AI off, stops the server and downloads, and removes completed and partial
managed files. Enabling AI after clearing downloads them again. Cleanup failures
appear in Settings with a retry action.

Runtime installation supports Apple Silicon, Intel Mac, Windows x64, and Linux
x64. The app manages the runtime and model together; no local paths, environment
variables, or manual installation are required. Legacy runtime/model path
overrides are ignored. After the initial download, enabled installations can be
reused offline across application restarts. Other platforms do not currently
support local AI.

After setup completes, the first explanation starts one app-owned loopback
server. Its model remains loaded until AI is disabled or the application quits
(closing the window on macOS does not quit).
Apple Silicon uses Metal; other platforms initially use CPU inference. Startup
can take up to 60 seconds, and individual requests time out after 30 seconds.
No source is sent to remote services and prompts are not logged or persisted.

Method explanations include the method source and the complete focus graph.
Selection explanations include the complete containing file. The 8K context
budget includes instructions and output; oversized context is rejected rather
than silently shortened. Explanations contain two short sentences, which may
wrap visually in narrow panels. Changes to selection, source, or navigation
cancel obsolete work; Escape dismisses a selection tooltip. Failed method
requests can be retried with the “Retry explanation” button.

Local explanations can miss subtle control flow, side effects, or external-call
behavior and require review against the source. Memory depends on the model,
context, and backend. To evaluate a real setup,
record cold-start time, warm explanation time, and the llama-server process's
peak memory while navigating `examples/OrderSystem`, then check its summaries
against method bodies and selected branches/calls. Runtime/model assets are
not included in installers or committed to the repository.

A historical Apple Silicon smoke run with llama.cpp v0.6.0 and the smaller 0.5B model
returned responses through both explanation paths, using roughly 728 MiB of
server RSS after the requests. This is a single warm-cache sample, not peak
memory or a performance guarantee. The model sometimes confused the highlighted
statement with other file content or produced unhelpful sentences; valid JSON
does not establish explanation accuracy.

## CI, releases, and application updates

GitHub Actions tests and packages macOS (Apple Silicon and Intel), Windows x64,
and Linux x64. Version-tag pushes create a draft release after every platform
succeeds. Installed apps support private GitHub update checks and downloads using
a read-access token supplied separately by each installation; restarting installs
a downloaded update. macOS automatic installation requires code signing.

See [the release guide](docs/RELEASING.md) for version tags, signing secrets,
artifact formats, token configuration, and publishing drafts. The first release
with the native updater is `3.3.0`; development builds do not check the feed.

## Electron UI regression tests

From `apps/desktop`, run `bun run test:e2e --headed` to build and watch the suite,
or `bun run test:e2e --headless` to run without visible windows. Subsequent runs
can use `bun run test:e2e:run --headed` or `--headless` against prepared builds.
Open results with `bun run test:e2e:report`. CI always uses headless Electron on
all four platform jobs (Linux uses Xvfb). See [the E2E guide](apps/desktop/tests/e2e/README.md).

Graph colours, including focus, callers, callees, diff impact and execution flow,
are configured in `apps/desktop/src/graph/colors.ts`. Method cards have fixed
dimensions; overflowing names scroll on hover, focus or selection. Their full
signatures include parameter types and names. Drag the canvas or use Control
mouse navigation in any view; double-click a node to toggle its code panel.
Execution flow also tracks individual block visits in a breadcrumb trail.

`packages/` groups separately built source components in this repository.
The C# analyzer is in `packages/csharp-analyzer/`, and its staged runtime assets
are in `apps/desktop/resources/csharp-analyzer/`.
