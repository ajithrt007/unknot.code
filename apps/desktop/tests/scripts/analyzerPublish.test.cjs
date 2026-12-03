const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

test("local publishing omits unsupported workers while release publishing requires them", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "unknot-publish-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const scripts = path.join(root, "scripts"), bin = path.join(root, "bin");
  fs.mkdirSync(scripts); fs.mkdirSync(bin);
  for (const script of ["build-csharp-analyzer.sh", "collect-csharp-analyzer.sh"])
    fs.copyFileSync(path.resolve(__dirname, "../../../../scripts", script), path.join(scripts, script));
  fs.writeFileSync(path.join(bin, "dotnet"), `#!/bin/bash
if [[ "$1" == "--version" ]]; then echo "$FAKE_SDK"; exit; fi
framework=""; output=""; target=""
while [[ $# -gt 0 ]]; do
  case "$1" in -f) framework="$2"; shift ;; -o) output="$2"; shift ;; -p:TargetFrameworks=*) target="\${1#*=}" ;; esac
  shift
done
[[ "$framework" == "$target" ]] || exit 4
if [[ "$framework" == net11.0 && "$FAKE_SDK" == 10.* ]]; then exit 5; fi
mkdir -p "$output"; touch "$output/CSharpAnalyzer"
`, { mode: 0o755 });
  function run(script, sdk, ...args) {
    return spawnSync("bash", [path.join(scripts, script), "osx-arm64", ...args], {
      env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH, FAKE_SDK: sdk }, encoding: "utf8"
    });
  }
  assert.equal(run("build-csharp-analyzer.sh", "10.0.400", "--available-only").status, 0);
  assert.equal(run("collect-csharp-analyzer.sh", "10.0.400", "--available-only").status, 0);
  assert.deepEqual(fs.readdirSync(path.join(root, "apps/desktop/resources/csharp-analyzer")).sort(), ["net10.0", "net8.0"]);
  assert.notEqual(run("build-csharp-analyzer.sh", "10.0.400").status, 0);
  assert.equal(run("build-csharp-analyzer.sh", "11.0.100", "--available-only").status, 0);
  assert.equal(run("collect-csharp-analyzer.sh", "11.0.100", "--available-only").status, 0);
  assert.deepEqual(fs.readdirSync(path.join(root, "apps/desktop/resources/csharp-analyzer")).sort(), ["net10.0", "net11.0", "net8.0"]);
});
