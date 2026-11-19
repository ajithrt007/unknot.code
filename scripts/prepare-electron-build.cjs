// Remove obsolete compiled modules before writing the current main-process build.
const fs = require("node:fs");
const path = require("node:path");
fs.rmSync(path.resolve(__dirname, "../apps/desktop/dist-electron"), { recursive: true, force: true });
