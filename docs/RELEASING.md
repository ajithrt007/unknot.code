# CI, releases, and private updates

The source repository and its GitHub releases remain private. CI runs tests and
builds installers for macOS Apple Silicon, macOS Intel, Windows x64, and Linux
x64. Download test installers from the **Tests and builds** workflow artifacts.
GitHub Actions must be enabled and have sufficient runner minutes available.

## Create a release

The application version is in `apps/desktop/package.json` (currently `3.3.0`).
A release tag must match that version exactly. Commit and push the source first,
then create and push its tag:

```sh
git push origin 0.1.0
git tag v3.3.0
git push origin v3.3.0
```

Use your current branch instead of `0.1.0` when working on another branch. For
later releases, increment the package version, update the Bun lockfile if needed,
commit, and use the new version tag. Do not reuse published version numbers.

The **Release** workflow tests and builds all platforms. Once every build
succeeds, it creates a **draft GitHub release** containing:

- macOS: separate ARM64 and x64 DMG installers and ZIP update payloads.
- Windows: NSIS installer and portable EXE.
- Linux: AppImage and DEB.
- Update manifests (`latest.yml`, `latest-mac.yml`, `latest-linux.yml`) and blockmaps.

Review the draft's notes and assets, then click **Publish release** in GitHub.
Drafts and prereleases are not offered to installed stable clients. A failed
platform build prevents draft assembly; payload checksums and versions are
validated before upload. Both Mac architectures are merged into one manifest.
Published releases cannot be overwritten by rerunning the workflow.

You can rerun an existing tag using **Release → Run workflow → tag**. GitHub shows
the Run workflow button only after the workflow exists on the repository's
**default branch**; version-tag pushes work on any branch containing the workflow.
The workflow's built-in `GITHUB_TOKEN` publishes the draft; no publisher PAT is
needed for releases in this repository.

## Signing and notarization

Unsigned builds work as manual installation artifacts. **macOS automatic
installation requires a signed app**; install a signed release manually before
relying on its updater. For normal Mac distribution, also notarize the app.
Configure these repository Actions secrets to enable signing in release builds:

| Secret | Purpose |
| --- | --- |
| `MAC_CSC_LINK` | Base64-encoded Developer ID Application `.p12` certificate |
| `MAC_CSC_KEY_PASSWORD` | Password for that certificate |
| `APPLE_ID` | Apple account used for notarization |
| `APPLE_APP_SPECIFIC_PASSWORD` | App-specific notarization password |
| `APPLE_TEAM_ID` | Apple Developer team ID |
| `WIN_CSC_LINK` | Optional Windows signing certificate, base64 `.p12` |
| `WIN_CSC_KEY_PASSWORD` | Optional Windows certificate password |

Leave signing secrets unset for unsigned test/manual builds. The CI workflow
never uses signing secrets; only the Release workflow uses them. Certificate
private keys and CI tokens are not packaged into installers.

## Configure each installation for private updates

Each person needs their **own GitHub token**, from an account with read access to
`ajithrt007/unknot.code`. A fine-grained PAT restricted to this repository with
**Contents: Read-only** is sufficient for release metadata/assets. Do not share a
publisher token or embed a token in `electron-builder.json`, source, or binaries.

Set the following environment variable before launching the installed app, or
put the assignment in `.env.local` inside its Electron userData directory:

```dotenv
UNKNOT_CODE_UPDATE_TOKEN=your-individual-read-access-token
```

Default userData locations:

- macOS: `~/Library/Application Support/UnKnot Code/`
- Windows: `%APPDATA%\UnKnot Code\`
- Linux: `~/.config/UnKnot Code/` (or the configured `XDG_CONFIG_HOME`).

Protect the token file with user-only permissions (`chmod 600 .env.local` on
macOS/Linux), and restart the app after creating or changing it. AI runtime and
model files are managed by the app and require no path configuration. The token
stays in Electron's main process; renderer IPC only receives update state and
download progress.

Installed supported builds check shortly after launch and every six hours,
automatically download a newer stable release, and offer **Restart now** to
install it after application resources are closed. You can also check manually
in Settings or Projects. Missing/expired credentials produce a configuration or
update error rather than silently reporting that the app is current.

Automatic installation is supported for signed macOS builds, Windows NSIS
installations, and Linux AppImage installations. Windows portable and Linux DEB
packages are updated manually. Development runs do not contact the update feed.
The local launch script does not load `.env` files, and development builds do
not read private-update credentials.
This is the first native-updater release: install `3.3.0` manually; subsequent
published versions can update through this mechanism. Online installation still
needs end-to-end validation with two published, appropriately signed releases.

## Runtime prerequisites

Install a .NET SDK (8 or newer; 10 recommended) to analyze projects. Installers
include both framework-dependent analyzer workers, not the SDK itself. AI
features default off; missing llama.cpp and Qwen GGUF files download on opt-in
after a disk-space check. Inference stays local. Local model files, `.env.local`,
databases, and build outputs are excluded from Git commits and release installers.
