#!/usr/bin/env node
// Local Windows x64 NSIS build. macOS uses an isolated staging app.
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const root = path.resolve(__dirname, "..");
const desktop = path.join(root, "apps/desktop");
function run(command, args, cwd = root, options = {}) {
  const result = spawnSync(command, args, { cwd, stdio: "inherit", shell: false, ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} failed (${result.status})`);
  return result;
}
function git(...args) {
  const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
  if (result.status !== 0) throw new Error("Cannot inspect source revision");
  return result.stdout.trim();
}
function sourceSnapshot() {
  const hash = createHash("sha256");
  const files = git("ls-files", "--cached", "--others", "--exclude-standard", "-z").split("\0").filter(Boolean).sort();
  for (const name of files) {
    hash.update(name + "\0");
    const file = path.join(root, name);
    hash.update(fs.existsSync(file) ? fs.readFileSync(file) : "<deleted>");
  }
  return { sourceCommit: git("rev-parse", "HEAD"), sourceTreeSha256: hash.digest("hex"), dirty: !!git("status", "--porcelain") };
}
function assertWindowsX64(file) {
  const fd = fs.openSync(file, "r");
  try {
    const dos = Buffer.alloc(64); fs.readSync(fd, dos, 0, 64, 0);
    if (dos.toString("ascii", 0, 2) !== "MZ") throw new Error(`Not a Windows binary: ${file}`);
    const pe = Buffer.alloc(6); fs.readSync(fd, pe, 0, 6, dos.readUInt32LE(60));
    if (pe.toString("ascii", 0, 4) !== "PE\0\0" || pe.readUInt16LE(4) !== 0x8664) throw new Error(`Not a Windows x64 binary: ${file}`);
  } finally { fs.closeSync(fd); }
}
function editWindowsResources(file, version) {
  const pe = require(path.join(desktop, "node_modules/pe-library"));
  const resedit = require(path.join(desktop, "node_modules/resedit"));
  const executable = pe.NtExecutable.from(fs.readFileSync(file), { ignoreCert: true });
  const resources = pe.NtExecutableResource.from(executable);
  const icon = resedit.Data.IconFile.from(fs.readFileSync(path.join(desktop, "build/icon.ico")));
  for (const group of resedit.Resource.IconGroupEntry.fromEntries(resources.entries)) {
    resedit.Resource.IconGroupEntry.replaceIconsForResource(resources.entries, group.id, group.lang, icon.icons.map(item => item.data));
  }
  const parts = version.split(".").map(Number);
  for (const info of resedit.Resource.VersionInfo.fromEntries(resources.entries)) {
    info.setFileVersion(...parts, 0, 1033); info.setProductVersion(...parts, 0, 1033);
    info.setStringValues({ lang: 1033, codepage: 1200 }, { FileDescription: "UnKnot Code", ProductName: "UnKnot Code", CompanyName: "UnKnot Code", InternalName: "UnKnot Code", OriginalFilename: "UnKnot Code.exe" });
    info.outputToResourceEntries(resources.entries);
  }
  resources.outputResource(executable);
  fs.writeFileSync(file + ".edited", Buffer.from(executable.generate())); fs.renameSync(file + ".edited", file);
  assertWindowsX64(file);
}
async function build(output) {
  if (!["win32", "darwin"].includes(process.platform) || process.platform === "win32" && process.arch !== "x64") throw new Error("Build locally on Windows x64 or macOS. No GitHub Actions are required.");
  output = path.resolve(output);
  if (fs.existsSync(output) && fs.readdirSync(output).length) throw new Error(`Output must be empty: ${output}`);
  const before = sourceSnapshot();
  run("bun", ["install", "--frozen-lockfile"], desktop);
  const pkg = require(path.join(desktop, "package.json"));
  run("bun", ["run", "build"], desktop);
  run("bun", ["run", "build:electron"], desktop);
  run("node", ["--test", path.join(desktop, "tests/packaging/windowsWebsiteRelease.test.cjs"), path.join(desktop, "tests/electron/updateService.test.cjs")]);
  let app = desktop;
  let workspace;
  if (process.platform === "darwin") {
    const os = require("node:os"); workspace = fs.mkdtempSync(path.join(os.tmpdir(), "unknot-windows-app-")); app = workspace;
    for (const name of ["package.json", "bun.lock"]) fs.copyFileSync(path.join(desktop, name), path.join(app, name));
    for (const name of ["dist", "dist-electron", "build"]) fs.cpSync(path.join(desktop, name), path.join(app, name), { recursive: true });
    run("bun", ["install", "--frozen-lockfile", "--production", "--ignore-scripts", "--os=win32", "--cpu=x64"], app);
  }
  try {
    const staged = path.join(app, "resources/csharp-analyzer");
    fs.rmSync(staged, { recursive: true, force: true });
    for (const framework of ["net8.0", "net10.0", "net11.0"]) {
      const target = path.join(staged, framework);
      run("dotnet", ["publish", "packages/csharp-analyzer/CSharpAnalyzer.csproj", "-c", "Release", "-f", framework,
        "-r", "win-x64", "-p:RuntimeIdentifiers=", "--self-contained", "false", "--disable-build-servers", "-o", target]);
      for (const name of fs.readdirSync(target)) if (name.endsWith(".pdb")) fs.unlinkSync(path.join(target, name));
      assertWindowsX64(path.join(target, "CSharpAnalyzer.exe"));
    }
    const config = JSON.parse(fs.readFileSync(path.join(desktop, "electron-builder.json"), "utf8"));
    config.directories = { ...config.directories, output };
    // The temporary macOS packaging directory is not inside the source tree.
    // Resolve the Python worker from the checkout instead of relative to it.
    config.extraResources = config.extraResources.map(resource => resource.to === "python-analyzer"
      ? { ...resource, from: path.join(root, "packages/python-analyzer") } : resource);
    if (process.platform === "darwin") { config.npmRebuild = false; config.win.signAndEditExecutable = false; }
    const builder = require(path.join(desktop, "node_modules/electron-builder"));
    const targets = builder.Platform.WINDOWS.createTarget(["nsis"], builder.Arch.x64);
    await builder.build({ projectDir: app, targets, publish: "never", config: { ...config, electronVersion: require(path.join(desktop, "node_modules/electron/package.json")).version,
      afterPack: async context => {
        assertWindowsX64(path.join(context.appOutDir, "UnKnot Code.exe"));
        if (!fs.existsSync(path.join(context.appOutDir, "resources/python-analyzer/worker.py"))) {
          throw new Error("Packaged Python analyzer is missing");
        }
        if (process.platform === "darwin") editWindowsResources(path.join(context.appOutDir, "UnKnot Code.exe"), pkg.version);
      } } });
    const after = sourceSnapshot();
    if (JSON.stringify(before) !== JSON.stringify(after)) throw new Error("Desktop source changed during packaging; these artifacts must not be released");
    fs.writeFileSync(path.join(output, "release-provenance.json"), JSON.stringify({ version: pkg.version, ...before, platform: "win32", arch: "x64", target: "nsis", builtOn: process.platform,
      installationTested: false, upgradeTested: false }, null, 2) + "\n");
    console.log(`Built Windows x64 Setup locally: ${output}. Installation/upgrade on Windows has NOT been verified.`);
  } finally { if (workspace) fs.rmSync(workspace, { recursive: true, force: true }); }
}
module.exports = { build, sourceSnapshot, assertWindowsX64 };
if (require.main === module) build(path.resolve(process.argv[2] || path.join(root, "apps/desktop/release/windows-x64"))).catch(error => { console.error(error.stack || error.message); process.exitCode = 1; });
