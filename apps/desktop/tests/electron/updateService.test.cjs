const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { UpdateService, updateConfig } = require("../../dist-electron/updateService.js");
class Driver extends EventEmitter {
  checks = 0; downloads = 0;
  setFeedURL(feed) { this.feed = feed; }
  async checkForUpdates() { this.checks++; this.emit("checking-for-update"); return this.check?.(); }
  async downloadUpdate() { this.downloads++; this.emit("update-downloaded", { version: "3.3.1" }); return []; }
}
function fixture(t, options = {}) {
  const driver = new Driver(); let installs = 0;
  const service = new UpdateService(driver, { version: "3.3.0", packaged: true, platform: "win32", arch: "x64", token: "example-read-token", ...options }, async () => { installs++; });
  t.after(() => service.dispose());
  return { driver, service, installs: () => installs };
}

test("updates stay offline in development/manual packages and require a private read token", async t => {
  for (const options of [{packaged:false}, {platform:"linux",appImage:false}, {portable:true}, {platform:"darwin",token:""}, {platform:"darwin",token:"   "}]) {
    const f = fixture(t, options);
    await f.service.check(); f.service.start();
    assert.equal(f.driver.checks, 0);
    assert.ok(["disabled","error"].includes(f.service.get().status));
    assert.equal(f.driver.feed, undefined);
  }
});

test("public Windows x64 updates progress and install only after explicit restart", async t => {
  const f = fixture(t);
  assert.deepEqual(f.driver.feed, {provider:"generic",url:"https://unknotcode.com/downloads/windows/x64/"});
  assert.equal(f.driver.autoDownload, true); assert.equal(f.driver.autoInstallOnAppQuit, false);
  assert.equal(f.driver.allowPrerelease, false); assert.equal(f.driver.allowDowngrade, false);
  await assert.rejects(f.service.restart(), /Download an update/);
  const states = []; f.service.onChange = state => states.push(state.status);
  f.driver.check = async () => { f.driver.emit("update-available", {version:"3.3.1",releaseNotes:[{note:"A fix."}]}); };
  await f.service.check();
  assert.equal(f.service.get().status, "available"); assert.equal(f.service.get().notes, "A fix.");
  f.driver.emit("download-progress", {percent: 52.6});
  assert.equal(f.service.get().progress, 53); assert.equal(f.installs(), 0);
  f.driver.emit("update-downloaded", {version:"3.3.1"});
  assert.equal(f.service.get().status, "downloaded");
  await f.service.restart(); assert.equal(f.installs(), 1);
  assert.deepEqual(states, ["checking","available","downloading","downloaded"]);
  assert.ok(!JSON.stringify(f.service.get()).includes("example-read-token"));
});

test("Windows x64 uses the public feed without private credentials", async t => {
  const f = fixture(t, { token: "", configError: "Unreadable private credentials" });
  await f.service.check();
  assert.equal(f.driver.checks, 1);
  assert.equal(f.driver.feed.provider, "generic");
});

test("other architectures retain the private feed", t => {
  const f = fixture(t, { arch: "arm64" });
  assert.equal(f.driver.feed.provider, "github");
});

test("checks coalesce, automatic remount checks are throttled, and errors redact tokens", async t => {
  const f = fixture(t); let release;
  f.driver.check = () => new Promise(resolve => release = resolve);
  const a = f.service.check(false), b = f.service.check(false);
  assert.equal(f.driver.checks, 1);
  f.driver.emit("update-not-available"); release(); await Promise.all([a,b]);
  assert.equal(f.service.get().status, "up-to-date");
  await f.service.check(false); assert.equal(f.driver.checks, 1);
  f.driver.check = async () => { throw new Error("Unauthorized example-read-token"); };
  await f.service.check(true);
  assert.equal(f.driver.checks, 2);
  assert.equal(f.service.get().error, "Unauthorized [redacted]");
  f.service.dispose(); assert.equal(f.driver.listenerCount("update-available"), 0);
});

test("only installed builds read private-update credentials, with environment precedence", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "unknot-updater-"));
  t.after(() => fs.rm(root,{recursive:true,force:true}));
  const data = path.join(root,"data");
  await fs.mkdir(data);
  await fs.writeFile(path.join(root,".env.local"),'UNKNOT_CODE_UPDATE_TOKEN=development-token\n');
  await fs.writeFile(path.join(data,".env.local"),'UNKNOT_CODE_UPDATE_TOKEN=installed-token\n');
  assert.deepEqual(await updateConfig(root,false,{}),{});
  assert.deepEqual(await updateConfig(data,false,{UNKNOT_CODE_UPDATE_TOKEN:"exported-token"}),{});
  assert.deepEqual(await updateConfig(data,true,{}),{token:"installed-token"});
  assert.deepEqual(await updateConfig(data,true,{UNKNOT_CODE_UPDATE_TOKEN:"exported-token"}),{token:"exported-token"});
});
