# Build and release Windows x64 to the website

## Local build, stage and verify (no GitHub Actions)

From `unknot.code`:

```sh
node scripts/release-windows-to-web.cjs --local-only
```

The default website is the original sibling `../unknot.web`; use `--web PATH` to
select another checkout. Both checkouts are retained. The command builds NSIS x64
only, stages a real Setup EXE, blockmap and update feed, builds the website, then
verifies full HTTP downloads, SHA-256/size, byte ranges and a real Playwright
browser download. Other platforms remain coming soon. No GitHub sign-in is needed
for this local-only path, and no Actions workflow runs.

Requirements: Node.js 22.13+, Bun, the .NET 11 SDK, installed desktop/website
dependencies and Chromium (`cd ../unknot.web && bun x playwright install chromium`).
Network access is required for dependencies and official Windows binaries.

On macOS the build uses a temporary isolated app directory. SQLite is provided by
Electron's Node runtime, so no platform-specific SQLite addon is downloaded.
Analyzer workers are cross-published for win-x64. Existing JavaScript PE resource
libraries preserve product branding; the installed electron-builder builds NSIS
without Wine or Windows CI. The local Mac result is unsigned. The Python worker is
included in the installer; Python analysis requires Python 3.10 or later on the
user's machine.

On Windows x64 the command uses the standard native electron-builder NSIS path.
This branch must be verified on Windows; the Mac cross-build does not establish
native Windows build success.

The ignored `releases/windows-x64.local.json` enables only an explicit local
preview. It is rejected on Vercel and never committed. To inspect on port 3000:

```sh
cd ../unknot.web
UNKNOT_LOCAL_RELEASE=1 bun run dev --port 3000
```

For local delivery checks you may explicitly select an existing artifact from the
same version/base commit. Its original source fingerprint is retained and source
differences are reported; this never authorizes publication of a stale build:

```sh
node scripts/release-windows-to-web.cjs --local-only --artifacts /absolute/output
```

For a standalone Setup build (no website), use:

```sh
node scripts/build-windows-release.cjs
```

It writes `apps/desktop/release/windows-x64/`; an existing non-empty output is never
silently overwritten. The reusable website command uses a fresh temporary output
and removes only its own temporary directory. Source edits during packaging or
verification abort publication. An explicit local-only artifact delivery check
does not consume current desktop edits and keeps the original artifact provenance. `.worktrees/`, .NET bin/obj, binaries and reports
are ignored, not deleted or copied into Git.

## Publish after real download verification

The same command without `--local-only` is the publishing path:

```sh
node scripts/release-windows-to-web.cjs
```

Before publishing:

1. Review/commit website download support and desktop source. Push their branches.
   The source must match its tracked remote branch and both trees must be clean.
2. Authenticate using GitHub's official flow: `gh auth login`. The account needs
   desktop release write access and website push access. The script uses the CLI's
   normal Git credential helper; it never reads stored credentials itself.
3. Set `UNKNOT_RELEASE_TOKEN` in the Vercel website project's build environment: a
   fine-grained GitHub token with **Contents:read** for `ajithrt007/unknot.code`.
   Never prefix it `NEXT_PUBLIC_`, commit it, or give it to desktop users. Do not
   enable the local-only override on Vercel.
4. Increment `apps/desktop/package.json` for each subsequent published release.
   Do not overwrite an existing public version/tag or replace its assets.

The command builds locally, creates a private draft `website-vX.Y.Z`, uploads only
Setup EXE/blockmap/latest.yml, and pins asset IDs, sizes and SHA-256 checksums in
`releases/windows-x64.json`. It verifies the real local website downloads before
publishing the draft, committing only the manifest and pushing the website branch.
A Vercel Git build fetches the pinned private assets and verifies them before
Next.js builds. The deployed installers are ordinary public CDN files; no token
is exposed to the browser or desktop update client. Large binaries never enter Git.
Git source upload limits do not apply to installers fetched during the build;
Vercel storage/bandwidth quotas still apply.

The Windows x64 updater uses `https://unknotcode.com/downloads/windows/x64/` as a
generic public feed. Other platforms keep their previous updater behavior. Older
private-feed Windows installations need a manual installer upgrade to switch feeds.

## Recovery

```sh
# Create/stage/verify but retain the pending manifest and draft, without pushing:
node scripts/release-windows-to-web.cjs --no-push

# Continue after --no-push, failed website verification, or a failed website push:
node scripts/release-windows-to-web.cjs --resume

# Verify the unpublished page only; this is NOT an installer download test:
cd ../unknot.web
node scripts/verify-downloads.mjs --allow-unpublished
```

`--resume` requires the same desktop source/version and matching pinned asset IDs.
It re-downloads the existing assets and checks their hashes, then reruns website
build and real download checks. It does not recreate the draft or replace assets.
If the draft has already been published but the push failed, it retries the pinned
manifest commit/push without force-pushing. An already-committed pending manifest
is supported. Changes to other website source must be reviewed and committed
before resuming; every attempt freezes and rechecks that attempt's website source.

If creation/upload failed before the pinned manifest was written, automatic resume
is intentionally refused. Inspect the incomplete draft in GitHub. Only an
unpublished, unused draft may be explicitly removed before retrying; never delete
or replace published assets. If desktop source changed, bump the version and make
a new build rather than pretending older artifacts match the new source.

A Vercel failure after push does not make the version mutable. Restore its pinned
manifest/build access and redeploy. Website rollback also rolls back the feed;
retain the intended newest manifest when rolling back unrelated content. Only the
current release is guaranteed to be present in a clean deployment, so in-flight
requests for an older installer may fail and need retrying against a newer feed.

## Verification boundaries

HTTP/browser downloads, checksums, PE architecture, product resources and package
contents can be checked on this Mac. They do **not** prove installation, app startup
or upgrade success on Windows. The provenance records `installationTested:false`
and `upgradeTested:false` until those checks are performed on a real Windows
installation/VM. No Windows installation/upgrade success is claimed by these tools.
The supplied optional Windows workflow is not used by the local release command.
