const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { AppSettingsStore } = require("../../dist-electron/appSettings.js");

test("AI preferences default off, persist across launches, and serialize rapid changes", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "unknot-settings-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const store = new AppSettingsStore(root);
  await store.load();
  assert.deepEqual(store.get(), { ai_features_enabled: false });
  await store.setAIEnabled(true);
  const reopened = new AppSettingsStore(root);
  await reopened.load();
  assert.equal(reopened.get().ai_features_enabled, true);
  await Promise.all([reopened.setAIEnabled(false), reopened.setAIEnabled(true), reopened.setAIEnabled(false)]);
  await reopened.flush();
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(root, "app-settings.json"), "utf8")), { ai_features_enabled: false });
  assert.deepEqual((await fs.readdir(root)), ["app-settings.json"]);
  await fs.writeFile(path.join(root, "app-settings.json"), '{"ai_features_enabled":"true"}');
  await reopened.load();
  assert.equal(reopened.get().ai_features_enabled, false);
  await fs.writeFile(path.join(root, "app-settings.json"), 'invalid json');
  await reopened.load();
  assert.equal(reopened.get().ai_features_enabled, false);
});

test("invalid or failed preference writes keep AI off and subsequent writes can recover", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "unknot-settings-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const blocked = path.join(root, "blocked");
  await fs.writeFile(blocked, "file");
  const store = new AppSettingsStore(blocked);
  await store.load();
  await assert.rejects(store.setAIEnabled("yes"), /enabled or disabled/);
  await assert.rejects(store.setAIEnabled(true));
  assert.equal(store.get().ai_features_enabled, false);
  await fs.unlink(blocked);
  await store.setAIEnabled(true);
  assert.equal(store.get().ai_features_enabled, true);
});
