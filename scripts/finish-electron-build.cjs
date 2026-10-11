const fs = require("node:fs");
const path = require("node:path");
const desktop = path.resolve(__dirname, "../apps/desktop");
fs.writeFileSync(path.join(desktop, "dist-electron/package.json"), JSON.stringify({ type: "commonjs" }) + "\n");
fs.cpSync(path.join(desktop, "electron/db/migrations"), path.join(desktop, "dist-electron/db/migrations"), { recursive: true });
