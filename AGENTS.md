# Repository Guidelines

## Project Structure & Module Organization

- `apps/desktop/src/`: React/TypeScript renderer; components, workspace state, domain graph operations, and React Flow adapters.
- `apps/desktop/electron/`: Electron main process, preload bridge, IPC handlers, project analysis, filesystem watching, and SQLite storage.
- `apps/desktop/electron/db/`: Drizzle schema and versioned SQL migrations.
- `packages/csharp-analyzer/`: C# Roslyn analyzer, project loading, graph construction, and JSON DTOs.
- `examples/OrderSystem/`: smoke-test fixture. `scripts/` contains local-run, publishing, resource-staging, and native-binding helpers.
- `apps/desktop/resources/csharp-analyzer/`: generated analyzer assets; do not commit published bundles.

## Build, Test, and Development Commands

Use Bun and the .NET 10 SDK for the current implementation. Run desktop package commands from `apps/desktop`.

- `./scripts/run-local.sh` (repository root): publish/stage the analyzer, prepare dependencies and Electron's native SQLite binding, and launch development.
- `./scripts/run-local.sh --check-only`: build without launching.
- `bun run dev`: start Vite; run `bun run electron:dev` in another terminal to launch Electron.
- `bun run build`: type-check and build the renderer.
- `bun run build:electron`: compile main-process code and copy migrations.
- `dotnet build packages/csharp-analyzer/CSharpAnalyzer.csproj` (root): compile the analyzer.
- `bun run db:generate` / `bun run db:check`: generate and validate Drizzle migrations.
- `bun run dist`: package installers after staging the analyzer.

## Coding Style & Naming Conventions

Match existing style: two-space indentation in TypeScript/TSX, four spaces in C#, double-quoted TypeScript strings, and semicolons. Use PascalCase for components/classes and camelCase for TypeScript functions/variables. Preserve snake_case wire fields such as `project_id` and `file_path`. TypeScript strict checking is enabled; no formatter or lint command is configured.

Keep renderer IPC access in `src/api/client.ts` and React Flow conversion in `src/graph/adapter.ts`. Update both domain type mirrors when IPC shapes change. Prefer asynchronous runtime filesystem/process operations.

## Testing Guidelines

Run `bun run test` for the Node service/component suite and `bun run test:e2e --headless` for the Playwright Electron suite. Use `--headed` to watch locally and `bun run test:e2e:report` to inspect the HTML report. See `apps/desktop/tests/e2e/README.md` for isolated fixtures and CI behaviour. Run both desktop builds and the analyzer build for relevant changes. Analyze `examples/OrderSystem`: expect nine methods and seven edges, with overloads distinct and BCL calls excluded. Manually check navigation, editing, file-change refresh, and affected UI behavior.

## Commit & Pull Request Guidelines

The repository has no commits yet, so no historical message convention exists. Use short imperative subjects, optionally scoped, such as `electron: make source reads asynchronous`. PRs should explain behavior changes, include verification commands/results, link relevant issues, and attach screenshots for UI changes. Include migrations with schema changes; exclude build outputs and local databases.
