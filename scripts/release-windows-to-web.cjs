#!/usr/bin/env node
// Build -> stage -> production HTTP verification -> commit/push website.
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const root = path.resolve(__dirname, "..");
const yaml = require(path.join(root, "apps/desktop/node_modules/js-yaml"));
function command(program, args, { cwd = root, capture = false, input, env = process.env } = {}) {
  const result = spawnSync(program, args, { cwd, input, env, encoding: "utf8", shell: false,
    stdio: capture ? ["pipe", "pipe", "pipe"] : ["pipe", "inherit", "inherit"] });
  if (result.error) throw new Error(`Cannot run ${program}: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`${program} failed (${result.status})${capture ? `: ${result.stderr.trim()}` : ""}`);
  return capture ? result.stdout.trim() : "";
}
function digest(file, algorithm) {
  const hash = createHash(algorithm);
  const fd = fs.openSync(file, "r"); const buffer = Buffer.alloc(1024 * 1024);
  try { let count; while ((count = fs.readSync(fd, buffer, 0, buffer.length, null))) hash.update(buffer.subarray(0, count)); }
  finally { fs.closeSync(fd); }
  return hash.digest(algorithm === "sha512" ? "base64" : "hex");
}
function inspectArtifacts(directory, version, sourceCommit, { allowDirty = false, sourceTreeSha256 } = {}) {
  const provenance = JSON.parse(fs.readFileSync(path.join(directory, "release-provenance.json"), "utf8"));
  if (provenance.version !== version || provenance.sourceCommit !== sourceCommit || provenance.platform !== "win32"
    || provenance.arch !== "x64" || provenance.target !== "nsis") throw new Error("Artifacts do not match this exact Windows x64 source/version");
  if (sourceTreeSha256 && provenance.sourceTreeSha256 !== sourceTreeSha256) throw new Error("Artifacts do not match the current desktop source tree; rebuild before releasing");
  if (provenance.dirty && !allowDirty) throw new Error("Artifacts were built from uncommitted desktop source; rebuild after committing before publishing");
  const installer = `UnKnot-Code-${version}-win-x64-setup.exe`;
  const metadata = yaml.load(fs.readFileSync(path.join(directory, "latest.yml"), "utf8"));
  if (metadata.version !== version || metadata.files?.length !== 1 || metadata.files[0].url !== installer) throw new Error("Update metadata must reference only this Windows x64 Setup EXE");
  const payload = path.join(directory, installer);
  if (metadata.files[0].sha512 !== digest(payload, "sha512") || metadata.files[0].size !== fs.statSync(payload).size) throw new Error("Installer/update metadata checksum or size mismatch");
  const fd = fs.openSync(payload, "r"); const magic = Buffer.alloc(2);
  try { fs.readSync(fd, magic, 0, 2, 0); } finally { fs.closeSync(fd); }
  if (magic.toString() !== "MZ") throw new Error("Setup is not a Windows executable");
  const files = [installer, `${installer}.blockmap`, "latest.yml"];
  if (fs.readdirSync(directory).filter(file => file.endsWith(".exe")).some(file => file !== installer)) throw new Error("Unexpected portable/other installer in release output");
  return { installer, assets: files.map(name => {
    const file = path.join(directory, name);
    const size = fs.statSync(file).size;
    if (!size) throw new Error(`Empty release file: ${name}`);
    return { name, size, sha256: digest(file, "sha256") };
  }) };
}
function fingerprint(repo, excluded = []) {
  const hash = createHash("sha256");
  hash.update(command("git", ["rev-parse", "HEAD"], { cwd: repo, capture: true }));
  const names = command("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], { cwd: repo, capture: true }).split("\0").filter(name => name && !excluded.includes(name)).sort();
  for (const name of names) { hash.update(name + "\0"); const file = path.join(repo, name); hash.update(fs.existsSync(file) ? fs.readFileSync(file) : "<deleted>"); }
  return hash.digest("hex");
}
function assertUnchanged(repo, expected, excluded = []) {
  if (fingerprint(repo, excluded) !== expected) throw new Error(`Source changed during release verification: ${repo}. No release will be pushed.`);
}
function originUrl(repo) {
  return command("git", ["remote", "get-url", "origin"], { cwd: repo, capture: true }).replace(/^git@github.com:/, "https://github.com/");
}
const credentialArgs = ["-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential"];
function releaseByTag(tag) {
  // GitHub's REST /releases/tags endpoint does not return unpublished drafts.
  // The CLI can locate drafts by tag; query its numeric release ID via REST so
  // private asset IDs, sizes and digests are available in both states.
  const view = JSON.parse(command("gh", ["release", "view", tag, "--repo", "ajithrt007/unknot.code", "--json", "databaseId"], { capture: true }));
  if (!Number.isSafeInteger(view.databaseId) || view.databaseId <= 0) throw new Error("Invalid GitHub release ID");
  return JSON.parse(command("gh", ["api", `repos/ajithrt007/unknot.code/releases/${view.databaseId}`], { capture: true }));
}
async function main(args) {
  if (args.includes("--help")) {
    console.log("Usage: node scripts/release-windows-to-web.cjs [--web ../unknot.web] [--artifacts DIR] [--local-only] [--no-push] [--resume]\nBuilds Windows x64 NSIS locally on Windows or macOS. --local-only stages a real installer for local verification without GitHub credentials or publishing. --resume re-verifies an existing pinned manifest/draft after --no-push or a failed verification. See docs/windows-website-release.md."); return;
  }
  const values = {};
  for (let index = 0; index < args.length; index++) {
    const flag = args[index];
    if (["--no-push", "--local-only", "--resume"].includes(flag)) { values[flag.slice(2)] = true; continue; }
    if (!["--web", "--artifacts"].includes(flag) || !args[index + 1] || args[index + 1].startsWith("--")) throw new Error(`Invalid option: ${flag}`);
    values[flag.slice(2)] = args[++index];
  }
  if (values["resume"] && values["local-only"]) throw new Error("For local-only re-verification use --local-only --artifacts DIR instead of --resume");
  const local = !!values["local-only"];
  const commonDir = path.resolve(root, command("git", ["rev-parse", "--git-common-dir"], { capture: true }));
  const originalDesktop = path.dirname(commonDir);
  const web = path.resolve(values.web || path.join(originalDesktop, "../unknot.web"));
  const manifestPath = "releases/windows-x64.json";
  for (const file of ["package.json", "scripts/prepare-downloads.mjs", "scripts/verify-downloads.mjs", manifestPath]) if (!fs.existsSync(path.join(web, file))) throw new Error(`Website release support missing: ${path.join(web, file)}`);
  if (!/^https:\/\/github\.com\/ajithrt007\/unknot\.web(?:\.git)?$/.test(originUrl(web))) throw new Error("Website origin is not ajithrt007/unknot.web");
  const sourceCommit = command("git", ["rev-parse", "HEAD"], { capture: true });
  let webHead = command("git", ["rev-parse", "HEAD"], { cwd: web, capture: true });
  const version = JSON.parse(fs.readFileSync(path.join(root, "apps/desktop/package.json"), "utf8")).version;
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error("Use a stable numeric desktop version");
  const rootFingerprint = fingerprint(root);
  const sourceTree = require("./build-windows-release.cjs").sourceSnapshot().sourceTreeSha256;
  const webFingerprint = fingerprint(web, [manifestPath]);
  const reuseLocalBuild = local && !!values.artifacts;
  const checkSources = () => { if (!reuseLocalBuild) assertUnchanged(root, rootFingerprint); assertUnchanged(web, webFingerprint, [manifestPath]); };
  let manifest = JSON.parse(fs.readFileSync(path.join(web, manifestPath), "utf8"));
  const tag = `website-v${version}`;
  let webBranch;
  if (!local) {
    if (command("git", ["status", "--porcelain"], { capture: true })) throw new Error("Commit desktop source changes before publishing. Use --local-only to build/verify without publishing.");
    const changed = command("git", ["diff", "--name-only", "HEAD", "-z"], { cwd: web, capture: true }).split("\0").filter(Boolean);
    const untracked = command("git", ["ls-files", "--others", "--exclude-standard", "-z"], { cwd: web, capture: true }).split("\0").filter(Boolean);
    if (untracked.length || changed.some(name => !values.resume || name !== manifestPath)) throw new Error("Commit website source changes before publishing. --resume permits only the pending manifest.");
    webBranch = command("git", ["branch", "--show-current"], { cwd: web, capture: true });
    if (!webBranch) throw new Error("Release the website from a named branch");
    command("gh", ["auth", "status"]);
    const tracked = spawnSync("git", ["rev-parse", "--abbrev-ref", "@{upstream}"], { cwd: root, encoding: "utf8" });
    const sourceRef = tracked.status === 0 ? tracked.stdout.trim().replace(/^origin\//, "") : command("git", ["branch", "--show-current"], { capture: true });
    const remoteHead = command("git", [...credentialArgs, "ls-remote", originUrl(root), `refs/heads/${sourceRef}`], { capture: true }).split(/\s/)[0];
    if (remoteHead !== sourceCommit) throw new Error(`Push this exact desktop commit to ${sourceRef} before publishing`);
    const remoteWebHead = command("git", [...credentialArgs, "ls-remote", originUrl(web), `refs/heads/${webBranch}`], { cwd: web, capture: true }).split(/\s/)[0];
    if (remoteWebHead !== webHead) {
      if (!values.resume) throw new Error("Website branch must match origin before publishing");
      command("git", ["merge-base", "--is-ancestor", remoteWebHead, webHead], { cwd: web });
      const pending = command("git", ["diff", "--name-only", remoteWebHead, webHead], { cwd: web, capture: true }).split("\n").filter(Boolean);
      if (pending.some(name => name !== manifestPath)) throw new Error("Only a previously verified manifest commit may be awaiting push during recovery");
    }
    if (values.resume) {
      if (!manifest || manifest.sourceTreeSha256 !== sourceTree || manifest.version !== version || manifest.sourceCommit !== sourceCommit || manifest.releaseTag !== tag) throw new Error("No matching pending manifest to resume. Do not overwrite an existing release.");
    } else if (manifest) {
      const compare = (a, b) => a.split(".").map(Number).reduce((difference, part, i) => difference || part - Number(b.split(".")[i]), 0);
      if (compare(version, manifest.version) <= 0) throw new Error(`Bump the desktop version above ${manifest.version} before releasing`);
    }
  }
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "unknot-windows-release-"));
  try {
    let artifacts;
    let assets;
    let installer;
    let draft = true;
    if (values.resume) {
      const remote = releaseByTag(tag);
      if (remote.target_commitish !== sourceCommit || manifest.assets.some(asset => !remote.assets.some(value => value.id === asset.id && value.name === asset.name && value.size === asset.size))) throw new Error("Draft/release assets do not match the pinned manifest; refusing recovery");
      draft = remote.draft;
      artifacts = path.join(temporary, "assets"); fs.mkdirSync(artifacts);
      command("gh", ["release", "download", tag, "--repo", "ajithrt007/unknot.code", "--dir", artifacts, ...manifest.assets.flatMap(asset => ["--pattern", asset.name])]);
      assets = manifest.assets; installer = manifest.installer;
      for (const asset of assets) if (digest(path.join(artifacts, asset.name), "sha256") !== asset.sha256 || fs.statSync(path.join(artifacts, asset.name)).size !== asset.size) throw new Error(`Downloaded release asset does not match the verified manifest: ${asset.name}`);
    } else {
      artifacts = values.artifacts ? path.resolve(values.artifacts) : path.join(temporary, "artifacts");
      if (!values.artifacts) await require("./build-windows-release.cjs").build(artifacts);
      ({ installer, assets } = inspectArtifacts(artifacts, version, sourceCommit, { allowDirty: local, sourceTreeSha256: reuseLocalBuild ? undefined : sourceTree }));
      const built = JSON.parse(fs.readFileSync(path.join(artifacts, "release-provenance.json"), "utf8"));
      if (reuseLocalBuild && built.sourceTreeSha256 !== sourceTree) console.log("Local-only verification of an existing earlier source snapshot; it cannot be published as the current edited desktop source.");
      checkSources();
      manifest = { version, sourceCommit, sourceTreeSha256: built.sourceTreeSha256, repository: "ajithrt007/unknot.code", releaseTag: tag, installer, ...(local ? { localOnly: true } : {}), assets };
      if (!local) {
        const existing = JSON.parse(command("gh", ["api", "--paginate", "--slurp", "repos/ajithrt007/unknot.code/releases?per_page=100"], { capture: true })).flat();
        if (existing.some(release => release.tag_name === tag)) throw new Error(`${tag} already exists. Use --resume with its pending manifest, or use a new version; never overwrite published assets.`);
        command("gh", ["release", "create", tag, "--repo", "ajithrt007/unknot.code", "--target", sourceCommit, "--title", `UnKnot Code ${version} — Windows x64`, "--notes", "Windows x64 Setup installer and website update feed.", "--draft"]);
        command("gh", ["release", "upload", tag, ...assets.map(asset => path.join(artifacts, asset.name)), "--repo", "ajithrt007/unknot.code"]);
        const uploaded = releaseByTag(tag);
        manifest.assets = assets.map(asset => {
          const remote = uploaded.assets.find(item => item.name === asset.name && item.size === asset.size);
          if (!remote) throw new Error(`Uploaded release asset missing: ${asset.name}`);
          if (remote.digest?.startsWith("sha256:") && remote.digest !== `sha256:${asset.sha256}`) throw new Error(`Remote release checksum mismatch: ${asset.name}`);
          return { ...asset, id: remote.id };
        });
        const retrieved = path.join(temporary, "uploaded-assets"); fs.mkdirSync(retrieved);
        command("gh", ["release", "download", tag, "--repo", "ajithrt007/unknot.code", "--dir", retrieved, ...manifest.assets.flatMap(asset => ["--pattern", asset.name])]);
        for (const asset of manifest.assets) if (digest(path.join(retrieved, asset.name), "sha256") !== asset.sha256 || fs.statSync(path.join(retrieved, asset.name)).size !== asset.size) throw new Error(`Remote asset verification failed: ${asset.name}`);
        artifacts = retrieved;
      }
    }
    const downloads = path.join(web, "public/downloads/windows/x64"); fs.mkdirSync(downloads, { recursive: true });
    for (const asset of assets) fs.copyFileSync(path.join(artifacts, asset.name), path.join(downloads, asset.name));
    const selectedPath = local ? "releases/windows-x64.local.json" : manifestPath;
    const bytes = JSON.stringify(manifest, null, 2) + "\n";
    fs.writeFileSync(path.join(web, selectedPath), bytes);
    const env = { ...process.env, UNKNOT_LOCAL_RELEASE: local ? "1" : "0" };
    command("bun", ["install", "--frozen-lockfile"], { cwd: web, env });
    for (const script of ["typecheck", "typecheck:demo", "test:downloads", "build", "verify:downloads"]) command("bun", ["run", script], { cwd: web, env });
    command("bun", ["x", "playwright", "test", "tests/downloads.spec.ts"], { cwd: web, env });
    checkSources();
    if (fs.readFileSync(path.join(web, selectedPath), "utf8") !== bytes) throw new Error("Release manifest changed during verification; refusing publication");
    if (local) { console.log("Real Windows installer verified locally. Local-only manifest is ignored by Git and forbidden on Vercel. No draft, commit or push created."); return; }
    if (values["no-push"]) { console.log("Real downloads verified. Draft and pending manifest retained. Continue safely with --resume; nothing was pushed."); return; }
    checkSources();
    if (draft) command("gh", ["release", "edit", tag, "--repo", "ajithrt007/unknot.code", "--draft=false"]);
    checkSources();
    const changes = command("git", ["diff", "HEAD", "--", manifestPath], { cwd: web, capture: true });
    if (changes) command("git", ["commit", "--only", "-m", `Publish Windows x64 ${version}`, "--", manifestPath], { cwd: web });
    command("git", [...credentialArgs, "push", originUrl(web), `HEAD:refs/heads/${webBranch}`], { cwd: web });
    console.log(`Published Windows x64 ${version} after real local HTTP and browser download verification. Check Vercel for deployment status.`);
  } finally { fs.rmSync(temporary, { recursive: true, force: true }); }
}
module.exports = { inspectArtifacts, digest, fingerprint, assertUnchanged };
if (require.main === module) main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
