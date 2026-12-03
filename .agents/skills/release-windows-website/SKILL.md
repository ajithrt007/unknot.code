---
name: release-windows-website
description: Build, verify, and publish an UnKnot Code Windows x64 installer and website update feed, or recover an interrupted website release. Use when preparing or shipping a desktop release through unknotcode.com; not for website-only changes.
---

# Release Windows x64 to the website

Use the repository's [release runbook](../../../docs/windows-website-release.md) and `scripts/release-windows-to-web.cjs` as the current source of truth; inspect them when using this skill. Do not assume release versions, branches, or testing status from a previous release.

## Prepare

1. Inspect the desktop and website Git status, branches, remotes, version, and `releases/windows-x64.json`. Preserve unrelated edits and untracked files. Ask only when the intended release content or destination cannot be determined; don't discard or silently commit unrelated work. An isolated website checkout passed via `--web` can avoid disturbing another checkout.
2. Determine the release version from `apps/desktop/package.json`; for a new public release it must be greater than the website manifest's version. Confirm the exact desktop commit includes the intended changes. For release requests targeting the default branch, verify its actual name; do not assume `master`. Ensure desktop source is committed and the exact release commit is pushed to the branch tracked by the release checkout. The script also requires a named website branch matching its remote and clean checkouts; `--resume` has the runbook's limited manifest exception.
3. Confirm Node.js, Bun, required .NET SDKs, website dependencies, Playwright Chromium and GitHub CLI are available. Use local Windows x64 packaging on macOS or Windows; do not rely on GitHub Actions. The current packaging script publishes net8, net10, and net11 analyzer workers, includes the Python worker, and verifies their packaged presence. Check the script for changed requirements. Python projects require a locally discoverable Python 3.10+; C# projects require a compatible .NET SDK.
4. For publication, GitHub CLI needs release write and website push access. Workflow-file changes may require GitHub's `workflow` permission; if GitHub rejects the push for missing scope, request authorization through GitHub's official device flow. Vercel's build-only `UNKNOT_RELEASE_TOKEN` needs Contents:read on the private desktop repository. Never print, commit, send to clients, or otherwise expose tokens.

## Build and publish

- Local rehearsal only, from the desktop repository root: `node scripts/release-windows-to-web.cjs --local-only`. This stages a local-only manifest and performs real HTTP, checksum, range, and browser-download checks without publishing. Use `--web PATH` for an alternative website checkout. Local verification using `--artifacts DIR` may use a prior snapshot and does not by itself authorize publishing it as current source.
- If explicitly requested to build an artifact separately, run `node scripts/build-windows-release.cjs OUTPUT_DIR` with a new empty output directory. A published artifact passed via `--artifacts DIR` must match the exact clean commit, source-tree fingerprint, version, and platform; rebuild if the source changed.
- When the user has requested a public release, run `node scripts/release-windows-to-web.cjs` (optionally `--web PATH` and `--artifacts DIR`). It uploads a private draft and re-downloads the pinned assets, verifies the website's real installer download before publishing, commits the manifest, and pushes the website. Do not manually bypass failed verification or publish a stale or dirty artifact.
- The installer, blockmap, and `latest.yml` live in the private desktop GitHub release; Vercel fetches their pinned IDs and checksums during its build and serves the files publicly. Do not commit binary artifacts or credentials, overwrite published assets/tags, or expose a release token to visitors. Other platforms remain unavailable unless the user explicitly requests and implements them.
- If the user also requests website copy changes, ensure the text matches the release and runtime prerequisites. Avoid publishing claims for features not yet in the available installer; preserve unrelated website changes. Verify both the final website deployment and its public `latest.yml`, and download and checksum the public installer when network access permits. Report any unverified deployment or download rather than inferring success from a push.

## Recovery and reporting

`--no-push` leaves a draft and pending manifest. For a matching source/version and pinned assets, use `--resume`; read the runbook for interrupted-upload and already-published-draft cases. Never overwrite a published release or delete a draft without establishing that it is unpublished and safe to remove. Preserve the actual failed state for recovery.

Report the desktop source commit, website commit, published version, deployment/feed status, and checks actually performed. The public Windows x64 feed is `https://unknotcode.com/downloads/windows/x64/`. Installed versions using that feed check and download updates in the background; installation requires the user to select Restart. Older private-feed installations may need a manual upgrade. Packaging on macOS, local HTTP checks, and browser downloads do not prove Windows installation, application startup, or upgrading: report those separately and do not claim they passed without a real Windows test. The macOS cross-built installer is unsigned unless signing has been explicitly configured and verified.
