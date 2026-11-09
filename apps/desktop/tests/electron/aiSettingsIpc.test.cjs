const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { AppSettingsStore } = require("../../dist-electron/appSettings.js");
const { AISetup } = require("../../dist-electron/aiSetup.js");

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "unknot-ai-ipc-"));
  const settings = new AppSettingsStore(root);
  await settings.setAIEnabled(true);
  const files = path.join(root, "ai");
  await fs.mkdir(files);
  await fs.writeFile(path.join(files, "model.gguf"), "cached model");
  await fs.writeFile(path.join(files, "runtime.part"), "partial runtime");
  const setup = new AISetup(root, { activate() {}, deactivate() {}, stopRuntime: async () => {}, freeBytes: async () => 0,
    fetcher: async () => { throw new Error("IPC test must not download"); } });
  t.after(async () => { await setup.close(); await fs.rm(root, { recursive: true, force: true }); });
  const handlers = new Map(), events = [];
  const electron = { ipcMain: { handle: (channel, callback) => handlers.set(channel, callback) },
    BrowserWindow: { getAllWindows: () => [{ webContents: { send: (channel, value) => events.push({ channel, value }) } }] } };
  const exports = {};
  new Function("exports", "require", await fs.readFile(path.join(__dirname, "../../dist-electron/ipc.js"), "utf8"))(
    exports, name => name === "electron" ? electron : require(name));
  exports.registerIpc({}, {}, {}, settings, {}, setup);
  return { root, files, settings, setup, events, call: (channel, args) => handlers.get(`unknot-code:${channel}`)({}, args) };
}

test("clear turns the persisted toggle off, broadcasts it, and deletes local AI files", async t => {
  const f = await fixture(t);
  const state = await f.call("clear-local-ai-files");
  assert.equal(state.enabled, false);
  assert.equal(state.status, "removing");
  assert.deepEqual(f.events.at(-1), { channel: "unknot-code:settings-changed", value: { ai_features_enabled: false } });
  assert.equal((await f.setup.settled()).status, "disabled");
  await assert.rejects(fs.stat(f.files), { code: "ENOENT" });
  const reopened = new AppSettingsStore(f.root); await reopened.load();
  assert.equal(reopened.get().ai_features_enabled, false);
});

test("the regular off toggle retains files and a subsequent clear removes them", async t => {
  const f = await fixture(t);
  await f.call("set-ai-enabled", { enabled: false }); await f.setup.settled();
  assert.equal(await fs.readFile(path.join(f.files, "model.gguf"), "utf8"), "cached model");
  assert.equal(await fs.readFile(path.join(f.files, "runtime.part"), "utf8"), "partial runtime");
  await f.call("clear-local-ai-files"); await f.setup.settled();
  await assert.rejects(fs.stat(f.files), { code: "ENOENT" });
});

test("clear follows an in-flight enable and leaves the saved preference off", async t => {
  const f = await fixture(t);
  await Promise.all([f.call("set-ai-enabled", { enabled: true }), f.call("clear-local-ai-files")]);
  await f.setup.settled();
  assert.equal(f.settings.get().ai_features_enabled, false);
  assert.equal(f.setup.snapshot().enabled, false);
  await assert.rejects(fs.stat(f.files), { code: "ENOENT" });
});

test("failed preference writes preserve files and the enabled preference, and clear can retry", async t => {
  const f = await fixture(t), originalFile = f.settings.file;
  f.settings.file = f.root;
  await assert.rejects(f.call("clear-local-ai-files"));
  assert.equal(f.settings.get().ai_features_enabled, true);
  assert.equal(f.events.length, 0);
  assert.equal(await fs.readFile(path.join(f.files, "model.gguf"), "utf8"), "cached model");
  f.settings.file = originalFile;
  await f.call("clear-local-ai-files"); await f.setup.settled();
  assert.equal(f.settings.get().ai_features_enabled, false);
  await assert.rejects(fs.stat(f.files), { code: "ENOENT" });
});
