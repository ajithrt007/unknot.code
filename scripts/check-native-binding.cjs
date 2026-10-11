const { spawnSync } = require("node:child_process");
const path = require("node:path");
const desktop = path.resolve(__dirname, "../apps/desktop");
const electron = require(path.join(desktop, "node_modules/electron"));
const probe = 'const Database = require("better-sqlite3"); const db = new Database(":memory:"); if (db.prepare("select 42 as answer").get().answer !== 42) process.exit(1); db.close();';
const result = spawnSync(electron, ["-e", probe], { cwd: desktop, env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, stdio: "inherit" });
if (result.error) throw result.error;
process.exit(result.status ?? 1);
