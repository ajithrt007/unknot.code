# CodeGraph

An Electron desktop app for exploring C# method calls. React/React Flow renders
the graph, Roslyn analyzes symbols, and SQLite stores the indexed graph locally.

## Requirements and development

- Bun for desktop dependencies and builds.
- .NET **10 SDK** to build both analyzer variants. End users need a compatible
  installed **.NET SDK 8+**; a runtime alone is insufficient. `global.json`, target
  frameworks and workloads must also be supported by that installation.
- Workers are published with `--self-contained false`: no runtime or SDK bundled.
  SDK 8–9 selects net8/Roslyn 4.14; SDK 10+ selects net10/Roslyn 5.9.

```sh
./scripts/run-local.sh                         # build, stage, launch development
./scripts/run-local.sh --rebuild-bridge --check-only
./scripts/build-roslyn-bridge.sh osx-arm64     # publish both worker variants
./scripts/collect-roslyn-bridge.sh osx-arm64   # stage both for packaging

# From apps/desktop:
bun install
bun run build                                 # renderer type check + Vite
bun run build:electron                        # main + DB worker + migrations
bun run dev                                   # Vite; separate terminal: electron:dev
bun run dist                                  # installer; stage workers first
```

`scripts/ensure-native-binding.sh` remains necessary: better-sqlite3 must match
Electron's Node ABI. Local-run invokes it and verifies an in-memory DB before
launching. Published worker bundles and local databases are gitignored.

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

All commands use `codegraph:`; renderer access is centralized in `src/api/client.ts`.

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

`CODEGRAPH_ROSLYN_BRIDGE` optionally points at a custom **protocol-v1** executable
(development/testing); an invalid override produces an error. Otherwise resolution
is the Electron-supplied resource directory at `roslyn-bridge/<net8.0|net10.0>/`,
then the exact development RID publish directory. `CODEGRAPH_DOTNET` optionally
selects the dotnet command; normal SDK and common GUI-install locations are checked.

Open only trusted repositories: MSBuild evaluation, restore and project tooling
can run repository-controlled build logic. This is not a sandboxed code viewer.

## Verification

```sh
# Repository root: build variants separately (also works without MSBuild node reuse).
dotnet build packages/roslyn-bridge/RoslynBridge.csproj -f net8.0 --disable-build-servers
dotnet build packages/roslyn-bridge/RoslynBridge.csproj -f net10.0 --disable-build-servers
# apps/desktop:
bun run test
bun run db:check
```

Tests use Node's test runner under Electron for native SQLite compatibility. They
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
and documentation. See `electron/`, `packages/roslyn-bridge/`, `src/` and `tests/`.
