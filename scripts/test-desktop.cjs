// Use Electron's Node ABI: the SQLite addon is intentionally built for Electron.
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const desktop = path.resolve(__dirname, "../apps/desktop");
const electron = require(path.join(desktop, "node_modules/electron"));
const tests = fs.readdirSync(path.join(desktop, "tests")).filter(file => file.endsWith(".test.cjs")).map(file => path.join(desktop, "tests", file));
const result = spawnSync(electron, ["--test", ...tests], { cwd: desktop, env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, stdio: "inherit" });
if (result.error) throw result.error;
process.exit(result.status ?? 1);
