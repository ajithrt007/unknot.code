# UnKnot Code for VS Code

Open a call graph next to the source editor. Follow callers and callees, then select a node to open its declaration.

## Use the graph

1. Open a source file in VS Code 1.110 or later.
2. Select **Open as Graph** in the editor toolbar or the Command Palette. Explorer also shows the action after VS Code checks the file.
3. The graph selects the first function or method in file order. Move the cursor in the source editor to follow other functions.
4. Select a graph node to open and highlight its declaration. Hold **Ctrl** and move the pointer to pan.

The extension supports languages whose VS Code providers return document symbols and call hierarchy data. Install and configure the language extension for your project when needed. YAML, JSON, JSONC, and SQL are outside this release. A function with no callers or callees can still open as a graph.

Use **UnKnot Code: Clear Graph Cache** to delete the local SQLite cache. The graph uses fresh results from the language provider for navigation.

## Usage analytics

Usage analytics are off by default. To turn them on, enable **UnKnot Code › Telemetry: Enabled** in Settings. VS Code must also allow usage telemetry.

An analytics-enabled build sends explicit graph actions to PostHog. These actions cover opening a graph, loading calls, selecting a node, opening source, and using Ctrl to pan. The load event includes an outcome and a duration range. Events include the extension version and a random ID for the current session. PostHog person profiles and GeoIP enrichment are disabled. Source code, file names, paths, symbol names, and account identities stay out of the events. PostHog stores the events under the project's retention settings.

## Build and test

Use Bun and Node.js 22 or later. Run these commands from the extension package directory.

```sh
bun install --frozen-lockfile
bun run build
bun run test
bun run package
```

Select **UnKnot Code Extension** in the repo's Run and Debug panel and press **F5** to open an Extension Development Host. The test command uses an isolated VS Code profile. Set `VSCODE_EXECUTABLE` to the VS Code binary to use an installed copy. Set `VSCODE_TEST_VERSION` to test a specific version when the runner downloads VS Code. On Linux, use `xvfb-run -a bun run test` if a display is unavailable.

Install the resulting `unknot-code-0.4.0.vsix` with **Install from VSIX…** in the Extensions menu or with this command.

```sh
code --install-extension unknot-code-0.4.0.vsix
```

To build with analytics, set `UNKNOT_POSTHOG_TOKEN` to the public PostHog project token. Set `UNKNOT_POSTHOG_HOST` to the capture origin for that project if it differs from `https://eu.i.posthog.com`. The build stays usable without a token.

## Publish a release

1. Review the package contents, redistribution terms, and Marketplace listing. Register the publisher in [Marketplace publisher management](https://marketplace.visualstudio.com/manage). Set the manifest publisher to the ID you register before the first public release. The manifest currently uses `unknot-code`.
2. Configure Trusted Publishing for this repository, the workflow file `vscode.yml`, and the `vscode-marketplace` environment. Give the environment required reviewers if you want a release approval.
3. Set environment variables `UNKNOT_POSTHOG_TOKEN` and `UNKNOT_POSTHOG_HOST` in that GitHub environment if the release should support analytics. Use a project token for event capture.
4. Run **VS Code extension** with **Publish to Marketplace** off to test and produce a VSIX. Install it in a clean VS Code profile. Check the graph with a supported file and an unsupported file. Check both telemetry settings before approving the release.
5. When ready, run the workflow for the release ref with **Publish to Marketplace** on. Use a new manifest version for each published update. Verify the public installation from the listing. [VS Code publishing guide](https://code.visualstudio.com/api/working-with-extensions/publishing-extension)
