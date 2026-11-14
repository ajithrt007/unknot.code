// Always publish and stage fresh workers before VS Code starts Electron.
const { spawnSync } = require("node:child_process");
const path = require("node:path");

const platforms = { darwin: "osx", linux: "linux", win32: "win" };
if (!platforms[process.platform] || !["arm64", "x64"].includes(process.arch)) {
  throw new Error(`Unsupported analyzer platform: ${process.platform}/${process.arch}`);
}
const rid = `${platforms[process.platform]}-${process.arch}`;
const repo = path.resolve(__dirname, "..");
for (const script of ["build-csharp-analyzer.sh", "collect-csharp-analyzer.sh"]) {
  const result = spawnSync("bash", [path.join(__dirname, script), rid], {
    cwd: repo,
    stdio: "inherit",
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
