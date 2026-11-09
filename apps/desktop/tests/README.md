# Desktop tests

Run all tests with `bun run test` from `apps/desktop`. The runner discovers
`*.test.cjs` files in these folders recursively.

- `analyzer/`: Roslyn analyzer behavior and its process protocol.
- `electron/`: Electron main-process services, IPC, storage, and supporting logic.
- `renderer/`: Renderer state, components, and graph presentation.
- `integration/`: Behavior spanning multiple parts of the application.
- `packaging/`: Release asset preparation.
- `helpers/`: Shared test utilities.
- `e2e/`: Playwright Electron UI tests (`*.spec.ts`), run separately with
  `bun run test:e2e`. See [the E2E guide](e2e/README.md) for commands and coverage.

Some integration and analyzer tests require the Roslyn debug executables and
installed .NET SDKs; see the repository's development instructions for setup.
