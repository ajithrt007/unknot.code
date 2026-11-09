const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const repo = path.resolve(__dirname, ".."), desktop = path.join(repo, "apps/desktop");
const mode = process.argv[2] || "run";
const args = process.argv.slice(3);
const headed = !process.env.CI && (mode === "debug" || args.includes("--headed"));
if (args.includes("--headed") && args.includes("--headless")) throw new Error("Choose either --headed or --headless.");
const forwarded = args.filter(arg => arg !== "--headed" && arg !== "--headless");
const env = { ...process.env, UNKNOT_E2E_HEADED: headed ? "1" : "0" };
function run(command, argv, cwd = desktop) {
  const result = spawnSync(command, argv, { cwd, env, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
if (mode === "prepare") {
  const platform = { darwin: "osx", win32: "win", linux: "linux" }[process.platform];
  if (!platform) throw new Error("Unsupported Electron test platform: " + process.platform);
  const rid = platform + "-" + process.arch;
  for (const script of ["build-csharp-analyzer.sh", "collect-csharp-analyzer.sh"])
    run("bash", [path.join(repo, "scripts", script), rid], repo);
  run("bun", ["x", "electron-rebuild", "--force", "--which-module", "better-sqlite3"]);
  run(process.execPath, [path.join(repo, "scripts/check-native-binding.cjs")], repo);
  run("bun", ["run", "build:electron"]); run("bun", ["run", "build"]);
} else if (!["run", "debug", "ai"].includes(mode)) throw new Error("Unknown E2E mode: " + mode);
const analyzer = path.join(desktop, "resources/csharp-analyzer/net10.0", process.platform === "win32" ? "CSharpAnalyzer.exe" : "CSharpAnalyzer");
for (const file of [analyzer, path.join(desktop, "dist-electron/application.js"), path.join(desktop, "dist/renderer/index.html")])
  if (!fs.existsSync(file)) throw new Error("Missing prepared app: " + file + ". Run bun run test:e2e first.");
if (mode === "ai") {
  const assets = process.env.UNKNOT_E2E_AI_ASSETS;
  if (!assets || !path.isAbsolute(assets) || !fs.existsSync(path.join(assets, "runtime/installation.json")))
    throw new Error("Set UNKNOT_E2E_AI_ASSETS to a dedicated AI asset directory containing runtime/installation.json and model weights.");
  env.UNKNOT_E2E_REAL_AI = "1";
} else delete env.UNKNOT_E2E_REAL_AI;
run(process.execPath, [path.join(desktop, "node_modules/typescript/bin/tsc"), "-p", "tsconfig.e2e.json"]);
console.log("Electron UI tests: " + (headed ? "headed" : "headless (hidden windows)") + ". Report: playwright-report/index.html");
run(process.execPath, [path.join(desktop, "node_modules/@playwright/test/cli.js"), "test",
  ...(mode === "debug" ? ["--debug"] : []), ...(mode === "ai" ? ["real-ai.spec.ts"] : []), ...forwarded]);
