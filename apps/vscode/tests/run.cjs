const { cp, mkdtemp, mkdir, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { runTests } = require("@vscode/test-electron");

async function main() {
  const temp = await mkdtemp(path.join(tmpdir(), "unknot-vscode-"));
  const extension = path.resolve(__dirname, "..");
  const workspace = path.join(temp, "workspace");
  const userData = path.join(temp, "user");
  try {
    await cp(path.join(__dirname, "fixtures/workspace"), workspace, { recursive: true });
    await mkdir(path.join(userData, "User"), { recursive: true });
    await writeFile(path.join(userData, "User", "settings.json"), JSON.stringify({
      "telemetry.telemetryLevel": "off",
      "workbench.startupEditor": "none",
      "workbench.enableExperiments": false,
    }));
    await runTests({
      vscodeExecutablePath: process.env.VSCODE_EXECUTABLE,
      version: process.env.VSCODE_TEST_VERSION || "stable",
      extensionDevelopmentPath: extension,
      extensionTestsPath: path.join(__dirname, "suite.cjs"),
      extensionTestsEnv: { UNKNOT_TEST_USER_DATA: userData },
      launchArgs: [
        "--user-data-dir", userData,
        "--extensions-dir", path.join(temp, "extensions"),
        "--disable-workspace-trust",
        "--skip-welcome",
        workspace,
      ],
    });
  } finally {
    await rm(temp, { recursive: true, force: true, maxRetries: 3 });
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
