// Use Electron's Node ABI: the SQLite addon is intentionally built for Electron.
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const desktop = path.resolve(__dirname, "../apps/desktop");
const electron = require(path.join(desktop, "node_modules/electron"));
function findTests(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) return findTests(file);
    return entry.isFile() && entry.name.endsWith(".test.cjs") ? [file] : [];
  });
}
const tests = findTests(path.join(desktop, "tests")).sort();
if (tests.length === 0) throw new Error("No desktop tests found");
const result = spawnSync(electron, ["--test", ...tests], { cwd: desktop, env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, stdio: "inherit" });
if (result.error) throw result.error;
process.exit(result.status ?? 1);
