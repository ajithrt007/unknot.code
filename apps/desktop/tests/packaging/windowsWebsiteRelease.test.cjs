const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { inspectArtifacts, digest } = require("../../../../scripts/release-windows-to-web.cjs");

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "unknot-windows-artifacts-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const installer = "UnKnot-Code-1.2.3-win-x64-setup.exe";
  const file = path.join(directory, installer);
  fs.writeFileSync(file, "MZtest-fixture-only");
  fs.writeFileSync(`${file}.blockmap`, "fixture-blockmap");
  fs.writeFileSync(path.join(directory, "latest.yml"), `version: 1.2.3\nfiles:\n  - url: ${installer}\n    size: ${fs.statSync(file).size}\n    sha512: ${digest(file, "sha512")}\n`);
  fs.writeFileSync(path.join(directory, "release-provenance.json"), JSON.stringify({ version: "1.2.3", sourceCommit: "a".repeat(40), platform: "win32", arch: "x64", target: "nsis" }));
  return { directory, installer, file };
}
test("website releases contain only verified Windows x64 Setup artifacts", t => {
  const f = fixture(t);
  const result = inspectArtifacts(f.directory, "1.2.3", "a".repeat(40));
  assert.equal(result.installer, f.installer);
  assert.equal(result.assets.length, 3);
});
test("stale source and corrupted payloads cannot reach the website", t => {
  const f = fixture(t);
  assert.throws(() => inspectArtifacts(f.directory, "1.2.3", "b".repeat(40)), /exact Windows/);
  fs.appendFileSync(f.file, "corruption");
  assert.throws(() => inspectArtifacts(f.directory, "1.2.3", "a".repeat(40)), /checksum/);
});
test("portable installers cannot be published by this command", t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.directory, "portable.exe"), "MZ");
  assert.throws(() => inspectArtifacts(f.directory, "1.2.3", "a".repeat(40)), /portable/);
});

test("uncommitted packaging inputs cannot be published as a clean release", t => {
  const f = fixture(t);
  const file = path.join(f.directory, "release-provenance.json");
  const provenance = JSON.parse(fs.readFileSync(file, "utf8"));
  fs.writeFileSync(file, JSON.stringify({ ...provenance, dirty: true, sourceTreeSha256: "b".repeat(64) }));
  assert.throws(() => inspectArtifacts(f.directory, "1.2.3", "a".repeat(40)), /uncommitted/);
  assert.throws(() => inspectArtifacts(f.directory, "1.2.3", "a".repeat(40), { allowDirty: true, sourceTreeSha256: "c".repeat(64) }), /source tree/);
  assert.equal(inspectArtifacts(f.directory, "1.2.3", "a".repeat(40), { allowDirty: true, sourceTreeSha256: "b".repeat(64) }).assets.length, 3);
});

test("changes made during release verification are detected, including new files", t => {
  const { spawnSync } = require("node:child_process");
  const { fingerprint, assertUnchanged } = require("../../../../scripts/release-windows-to-web.cjs");
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "unknot-release-guard-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  for (const args of [["init", "--quiet"], ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "--allow-empty", "-qm", "fixture"]]) {
    assert.equal(spawnSync("git", args, { cwd: directory }).status, 0);
  }
  const before = fingerprint(directory, ["manifest.json"]);
  fs.writeFileSync(path.join(directory, "manifest.json"), "pending manifest");
  assert.doesNotThrow(() => assertUnchanged(directory, before, ["manifest.json"]));
  fs.writeFileSync(path.join(directory, "source.ts"), "source edited while building");
  assert.throws(() => assertUnchanged(directory, before, ["manifest.json"]), /Source changed/);
});

test("the local cross-packager verifies Windows x64 executable headers", t => {
  const { assertWindowsX64 } = require("../../../../scripts/build-windows-release.cjs");
  const f = fixture(t);
  assert.throws(() => assertWindowsX64(f.file), /Windows x64|offset|bounds|range/i);
  const pe = Buffer.alloc(128); pe.write("MZ"); pe.writeUInt32LE(80, 60); pe.write("PE\0\0", 80); pe.writeUInt16LE(0x8664, 84);
  fs.writeFileSync(f.file, pe);
  assert.doesNotThrow(() => assertWindowsX64(f.file));
  pe.writeUInt16LE(0xAA64, 84); fs.writeFileSync(f.file, pe);
  assert.throws(() => assertWindowsX64(f.file), /Windows x64/);
});
