# CodeGraph (Electron + Bun)

A desktop developer tool that visualizes **method-level dependencies** in a
codebase. Methods are graph nodes; calls between them are directed edges.
Selecting a method highlights its callers and callees.

Initially supports **C#/.NET** (Roslyn). The frontend is React + React Flow,
the desktop shell is **Electron**, JS tooling is **Bun**, and the analyzer
is the same managed Roslyn helper run as a subprocess.

```
apps/desktop            Electron desktop app (React 18 + reactflow 11 renderer,
                        TypeScript main process in electron/)
packages/roslyn-bridge  C# Roslyn analyzer (self-contained, no SDK at runtime)
examples/OrderSystem    Sample .NET 8/10 project used to try the tool
scripts/                Build tooling (helper bundles, local run)
```

This is a port of the Tauri (`../code-graph`) build to Electron + Bun:
same React app, same examples, same Roslyn analyzer — only the desktop
shell and backend changed (Rust/Tauri → TypeScript/Electron, npm → Bun).

## Requirements

| Tool | Needed for | Install |
|---|---|---|
| **Bun** ≥ 1.1 | JS deps, dev, packaging | https://bun.sh |
| **.NET SDK** 10 | Building the Roslyn helper **once** | https://dotnet.microsoft.com |
| Node 18+ | Ships with Electron; no separate step | — |

End users do **not** need .NET installed: the helper ships as
self-contained bundles (one per OS) that embed the runtime, and the app
picks the right one automatically.

## Quick start

```sh
# One command: publish + stage RoslynBridge, bun install, launch dev.
./scripts/run-local.sh

# Then in the app, open this path (or use Browse…):
#   <repo>/examples/OrderSystem
```

Expected smoke result for `examples/OrderSystem`: **9 methods, 7 edges**
(see “Smoke oracle” below).

## How to run everything (step by step)

```sh
# 1. Build the C# helper as a self-contained bundle for your OS. Requires
#    the .NET SDK once. (RIDs: osx-arm64, osx-x64, win-x64, win-arm64,
#    linux-x64, linux-arm64.)
./scripts/build-roslyn-bridge.sh osx-arm64
#    Repeat for any other OS you want a bundle for, e.g.:
#    ./scripts/build-roslyn-bridge.sh win-x64
#    ./scripts/build-roslyn-bridge.sh linux-x64

# 2. Stage the bundle into the Electron app so it ships inside the
#    installer (electron-builder `extraResources`). Or just use
#    ./scripts/run-local.sh, which does steps 1–4 for you.
./scripts/collect-roslyn-bridge.sh osx-arm64

# 3. Install renderer + Electron deps (Bun)
(cd apps/desktop && bun install)

# 4a. Dev: Vite dev server + Electron window
(cd apps/desktop && bun run dev &)      # http://localhost:5173
(cd apps/desktop && bun run build:electron) # compile electron/ -> dist-electron
(cd apps/desktop && bunx electron . --dev)  # opens the window
#    …or simply: ./scripts/run-local.sh (does all of the above)

# 4b. Production build checks
(cd apps/desktop && bun run build)          # tsc + vite -> dist/renderer
(cd apps/desktop && bun run build:electron) # tsc -> dist-electron

# 4c. Packaged installer (dmg/nsis/AppImage via electron-builder)
(cd apps/desktop && bun run dist)
#    Output lands in apps/desktop/release/
```

> Skip step 1 if a bundle already exists in
> `packages/roslyn-bridge/bin/Release/net10.0/<rid>/publish/`.
> A missing bundle surfaces a clear error at analyze time listing every
> path searched — build it with step 1 or set `CODEGRAPH_ROSLYN_BRIDGE`
> to a prebuilt executable (see below).

### `run-local.sh` options

```
./scripts/run-local.sh [--rid <rid>] [--rebuild-bridge] [--skip-install]
                       [--build] [--check-only]
```

- `--rid` — override auto-detected .NET RID.
- `--rebuild-bridge` — re-publish RoslynBridge even if a bundle exists.
- `--skip-install` — skip `bun install`.
- `--build` — package a distributable instead of launching dev.
- `--check-only` — build renderer + electron main, don't launch.

## Using the app

1. **Open a project** — type a `.sln`, `.csproj`, or folder path, or click
   **Browse…** (Electron native dialog).
2. The backend discovers projects (parses `.sln`/`.csproj` as text — never
   spawns `dotnet`), runs `RoslynBridge <csproj>` per project, merges the
   graphs, and shows the call graph.
3. **Graph** — click a method node to focus it: its caller chain (up to the
   roots) + immediate callees stay visible, everything else dims.
4. **Explorer (left)** — classes → methods; search filters both.
5. **Editor (right)** — Monaco showing the selected method's source span;
   edits auto-save (debounced) back to the `.cs` file.
6. **Search palette** — `Cmd/Ctrl+Shift+F`, searches every method's source
   span backend-side.
7. **Tabs** — each opened project gets a tab; `Projects` tab lists recents
   (persisted in SQLite at Electron `userData/codegraph.db`).
8. File changes (`.cs`/`.csproj`/`.sln`) auto-refresh the open graph
   (debounced, via `chokidar` in the main process).

## Architecture

```
Renderer (React)                IPC (contextBridge)        Main (Node/Electron)
src/components/*  ──┐           window.electronAPI         electron/main.ts
src/graph/adapter  ─┤           invoke("codegraph:*")  →   electron/graphService.ts
src/domain/method ──┘           on("project-load-progress" electron/analyzer.ts
src/api/client.ts  ← ONLY file  on("project-files-changed") electron/bridge.ts
  that touches IPC                                          electron/solutionLoader.ts
                                                             electron/store.ts (SQLite via Drizzle)
                                                             electron/db/ (schema, client, migrations)
                                                              │
RoslynBridge (C#/.NET, self-contained) ←── spawn ─────────────┘
  prints one JSON doc {methods, edges} to stdout
```

Boundaries (same as the Tauri build):

- **Roslyn never leaks.** The helper returns JSON only; the main process
  converts DTOs → domain types in `electron/types.ts`.
- **No SDK at runtime.** `solutionLoader.ts` parses `.sln`/`.csproj` as
  text; the only child process is the self-contained `RoslynBridge`.
- **React Flow never leaks** past `src/graph/adapter.ts`.
- Stable string IDs (`csharp:<FQN-signature>`) identify methods everywhere.

### IPC channels

`codegraph:list-projects`, `open-project`, `load-project`,
`refresh-project`, `close-project`, `delete-project`, `get-method`,
`get-callers`, `get-callees`, `get-method-source`, `save-method-source`,
`search-methods` — plus `pick-path`, `open-external`, `app-version`, and
events `project-load-progress` / `project-files-changed`.

## Configuration / env vars

| Var | Purpose |
|---|---|
| `CODEGRAPH_ROSLYN_BRIDGE` | Explicit path to a `RoslynBridge` executable. Wins when it exists; a stale value is ignored (recorded in the error) and the search continues. |

Helper search order: env override → `process.resourcesPath/roslyn-bridge`
(packaged) → `apps/desktop/resources/roslyn-bridge` (dev) → dev-tree
publish dir `packages/roslyn-bridge/bin/Release/net10.0/<rid>/publish/`.

## Packaging

`electron-builder.json` bundles `dist/renderer`, `dist-electron`, and
`resources/roslyn-bridge` (via `extraResources`). The `--build` flow in
`run-local.sh` publishes + stages the bridge first, so installers work
with zero manual setup.

Updates: the renderer checks the same `latest.json` GitHub endpoint and
offers to open the releases page (no silent auto-install; `electron-updater`
can be added later without touching components — only `src/updater/useUpdater.ts`).

## Smoke oracle (`examples/OrderSystem`)

9 methods, 7 edges:

```
nodes: Program.Main, OrderService..ctor(OrderRepository),
       OrderService.GetOrder(int), OrderService.Print(Order),
       OrderService.PrintFooter(), OrderRepository.FindById(int),
       OrderRepository.FindById(int, bool),
       OrderProcessor..ctor(OrderService), OrderProcessor.Process(int)

edges: Main -> OrderProcessor..ctor
       Main -> OrderService..ctor
       Main -> OrderProcessor.Process(int)
       GetOrder(int) -> OrderRepository.FindById(int)
       Print(Order) -> PrintFooter()
       Process(int) -> GetOrder(int)
       Process(int) -> Print(Order)
```

BCL/synthetic targets (`Console.WriteLine`, `Dictionary.TryGetValue`, the
implicit `Order` record ctor) are excluded. `FindById(int)` vs
`FindById(int, bool)` are distinct nodes.

## Port notes (Tauri → Electron + Bun)

- Backend rewritten: Rust `GraphService`/`CSharpAnalyzer`/`Bridge`/`SolutionLoader`
  → `electron/*.ts` (same stages, same progress events, same merge/error semantics).
- Project registry: SQLite (`better-sqlite3` + Drizzle ORM,
  `electron/db/` with versioned migrations in `electron/db/migrations/`).
  The DB file is `userData/codegraph.db`. New tables go in
  `electron/db/schema.ts` (`bun run db:generate` regenerates migrations).
- IPC: `invoke("cmd", { args })` → `invoke("codegraph:cmd", {...})` via
  `contextBridge`; events via `webContents.send` instead of Tauri emits.
- File watching: `notify` crate → `chokidar` (same ignore rules: `.git`/`bin`/`obj`,
  only `.cs`/`.csproj`/`.sln`/`.props`/`.targets` trigger refresh).
- Package manager: `npm` → `bun`; `tauri dev/build` → `vite` + `electron .`
  / `electron-builder`. Added native **Browse…** dialog (free in Electron).
- Unchanged 1:1: `packages/roslyn-bridge` C# sources, `examples/OrderSystem`,
  renderer domain (`method.ts`), graph adapter, and all graph/editor/explorer
  components (only imports + Tauri event/updater shims changed).
