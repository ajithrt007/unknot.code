const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { localLlmConfig } = require("../dist-electron/localLlmConfig.js");
const { LocalLlm } = require("../dist-electron/localLlm.js");

test("VS Code/direct launches load checkout env without shell exports, preserving explicit overrides", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "unknot-config-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const desktop = path.join(root, "apps/desktop");
  const data = path.join(root, "data");
  await fs.mkdir(desktop, { recursive: true });
  await fs.mkdir(data);
  await fs.writeFile(path.join(root, ".env.local"), 'UNKNOT_CODE_LLAMA_SERVER="/runtime with spaces/llama-server"\nUNKNOT_CODE_LLM_MODEL="/models/qwen.gguf"\nOTHER_VALUE=ignored\n');
  assert.deepEqual(await localLlmConfig(desktop, data, false, {}), {
    executable: "/runtime with spaces/llama-server", model: "/models/qwen.gguf",
  });
  assert.deepEqual(await localLlmConfig(desktop, data, false, { UNKNOT_CODE_LLM_MODEL: "/custom/model.gguf" }), {
    executable: "/runtime with spaces/llama-server", model: "/custom/model.gguf",
  });
  // Packaged apps must not read an unrelated directory outside their installation.
  assert.deepEqual(await localLlmConfig(desktop, data, true, {}), { executable: undefined, model: undefined });
  await fs.writeFile(path.join(data, ".env.local"), 'UNKNOT_CODE_LLAMA_SERVER=/installed/server\nUNKNOT_CODE_LLM_MODEL=/installed/model\n');
  assert.deepEqual(await localLlmConfig(desktop, data, true, {}), { executable: "/installed/server", model: "/installed/model" });
});

test("missing config keeps opt-in disabled; unreadable config surfaces a setup error", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "unknot-config-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const desktop = path.join(root, "apps/desktop");
  assert.deepEqual(await localLlmConfig(desktop, root, false, {}), { executable: undefined, model: undefined });
  await fs.mkdir(path.join(root, ".env.local"));
  assert.deepEqual(await localLlmConfig(desktop, root, false, {
    UNKNOT_CODE_LLAMA_SERVER: "/exported/server", UNKNOT_CODE_LLM_MODEL: "/exported/model",
  }), { executable: "/exported/server", model: "/exported/model" });
  const config = await localLlmConfig(desktop, root, false, {});
  assert.match(config.configError, /Could not read/);
  const runtime = new LocalLlm(config);
  runtime.setEnabled(true);
  const status = await runtime.status();
  assert.equal(status.enabled, true);
  assert.equal(status.error, config.configError);
});
