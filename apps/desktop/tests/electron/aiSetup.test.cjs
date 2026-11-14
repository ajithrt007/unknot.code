const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { createHash } = require("node:crypto");
const tar = require("tar");
const { AISetup, availableStorage } = require("../../dist-electron/aiSetup.js");
const { downloadAsset, extractRuntime } = require("../../dist-electron/aiAssetTransfer.js");
const hash = data => createHash("sha256").update(data).digest("hex");
const tick = () => new Promise(resolve => setImmediate(resolve));

async function fixture(t, options = {}) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "unknot-ai-setup-"));
  const root = path.join(base, "data"), source = path.join(base, "source");
  await fs.mkdir(source);
  await fs.writeFile(path.join(source, "llama-server"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  await fs.writeFile(path.join(source, "libllama.dylib"), "runtime library");
  const archive = path.join(base, "runtime.tar.gz");
  await tar.c({ gzip: true, file: archive, cwd: source }, ["llama-server", "libllama.dylib"]);
  const runtimeData = await fs.readFile(archive), modelData = Buffer.from("GGUF-test-model-weights".repeat(100));
  const runtime = { name: "runtime.tar.gz", url: "https://test.invalid/runtime", bytes: runtimeData.length,
    installedBytes: 16384, sha256: hash(runtimeData), archive: "tar.gz", executable: "llama-server" };
  const model = { name: "model.gguf", url: "https://test.invalid/model", bytes: modelData.length,
    installedBytes: modelData.length, sha256: hash(modelData) };
  const requests = [], states = [], activated = [], stops = [];
  let free = 10 ** 9, transport;
  const fetcher = async (url, init = {}) => {
    requests.push({ url, range: init.headers?.Range });
    if (transport) return transport(url, init);
    const data = url === runtime.url ? runtimeData : modelData;
    const offset = Number(init.headers?.Range?.match(/bytes=(\d+)-/)?.[1] ?? 0);
    return new Response(data.subarray(offset), { status: offset ? 206 : 200,
      headers: { "content-length": String(data.length - offset), ...(offset ? { "content-range": `bytes ${offset}-${data.length - 1}/${data.length}` } : {}) } });
  };
  const setupOptions = { runtime, model, headroom: 32, freeBytes: async () => free, fetcher,
    activate: value => activated.push(value), deactivate() {}, stopRuntime: async () => { stops.push(true); }, ...options };
  const setup = new AISetup(root, setupOptions);
  setup.onChange = next => states.push(next);
  t.after(async () => { await setup.close(); await fs.rm(base, { recursive: true, force: true }); });
  return { base, root, source, runtime, model, runtimeData, modelData, requests, states, activated, stops, setup, setupOptions,
    setFree(value) { free = value; }, setTransport(value) { transport = value; }, fetcher,
    required: runtime.bytes + runtime.installedBytes + model.bytes + 32 };
}

test("storage preview performs no downloads and uses the destination volume before its directory exists", async t => {
  const f = await fixture(t);
  const state = await f.setup.getState();
  assert.equal(state.status, "disabled");
  assert.equal(state.required_free_bytes, f.required);
  assert.equal(state.installed_bytes, f.runtime.installedBytes + f.model.bytes);
  assert.equal(state.available_bytes, 10 ** 9);
  assert.equal(f.requests.length, 0);
  assert.ok(await availableStorage(path.join(f.base, "not-created", "ai")) > 0);
  await assert.rejects(fs.stat(path.join(f.root, "ai")), { code: "ENOENT" });
});

test("insufficient and unqueryable space transfer no bytes; exactly sufficient space installs both assets", async t => {
  for (const free of [0, NaN]) {
    const f = await fixture(t); f.setFree(free); f.setup.setEnabled(true);
    const blocked = await f.setup.settled();
    assert.equal(blocked.status, "error");
    assert.match(blocked.error, free === 0 ? /Not enough disk space/ : /Could not determine/);
    assert.equal(f.requests.length, 0);
    f.setFree(f.required); f.setup.retry();
    assert.equal((await f.setup.settled()).status, "ready");
    assert.deepEqual(f.requests.map(request => request.url), [f.runtime.url, f.model.url]);
    assert.ok(f.states.some(state => state.status === "downloading" && state.received_bytes === f.model.bytes));
    assert.ok(f.states.some(state => state.status === "extracting"));
    assert.ok(f.states.every(state => state.revision > 0));
    assert.deepEqual(await fs.readFile(f.activated[0].model), f.modelData);
    assert.equal((await fs.stat(f.activated[0].executable)).isFile(), true);
  }
});

test("completed installations are reusable offline with no free space; missing libraries reinstall only the runtime", async t => {
  const f = await fixture(t); f.setup.setEnabled(true);
  assert.equal((await f.setup.settled()).status, "ready");
  const requests = f.requests.length;
  f.setFree(0); f.setup.retry();
  assert.equal((await f.setup.settled()).status, "ready");
  assert.equal(f.requests.length, requests);
  const library = path.join(path.dirname(f.activated[0].executable), "libllama.dylib");
  await fs.unlink(library); f.setFree(f.runtime.bytes + f.runtime.installedBytes + 32); f.setup.retry();
  assert.equal((await f.setup.settled()).status, "ready");
  assert.equal(f.requests.length, requests + 1);
  assert.equal(f.requests.at(-1).url, f.runtime.url);
});

test("legacy environment and file overrides cannot bypass managed installation and cleanup", async t => {
  const f = await fixture(t);
  const executable = path.join(f.source, "llama-server"), model = path.join(f.base, "manual.gguf");
  await fs.writeFile(model, f.modelData);
  const old = [process.env.UNKNOT_CODE_LLAMA_SERVER, process.env.UNKNOT_CODE_LLM_MODEL];
  t.after(() => {
    for (const [key, value] of [["UNKNOT_CODE_LLAMA_SERVER", old[0]], ["UNKNOT_CODE_LLM_MODEL", old[1]]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  process.env.UNKNOT_CODE_LLAMA_SERVER = executable;
  process.env.UNKNOT_CODE_LLM_MODEL = model;
  await fs.mkdir(f.root);
  await fs.writeFile(path.join(f.root, ".env.local"), `UNKNOT_CODE_LLAMA_SERVER="${executable}"\nUNKNOT_CODE_LLM_MODEL="${model}"\n`);
  assert.equal((await f.setup.getState()).required_free_bytes, f.required);
  f.setup.setEnabled(true); assert.equal((await f.setup.settled()).status, "ready");
  assert.deepEqual(f.requests.map(request => request.url), [f.runtime.url, f.model.url]);
  assert.ok(f.activated[0].executable.startsWith(path.join(f.root, "ai", "runtime") + path.sep));
  assert.equal(f.activated[0].model, path.join(f.root, "ai", f.model.name));
  f.setup.setEnabled(false); assert.equal((await f.setup.settled()).status, "disabled");
  assert.deepEqual(await fs.readFile(f.activated[0].model), f.modelData);
  f.setup.clearFiles(); assert.equal((await f.setup.settled()).status, "disabled");
  await assert.rejects(fs.stat(path.join(f.root, "ai")), { code: "ENOENT" });
  assert.deepEqual(await fs.readFile(model), f.modelData);
  assert.ok(await fs.stat(executable));
});

test("only a missing managed model consumes space when the managed runtime is valid", async t => {
  const f = await fixture(t);
  f.setup.setEnabled(true); assert.equal((await f.setup.settled()).status, "ready");
  await fs.unlink(f.activated[0].model);
  f.setFree(f.model.bytes + 32); f.setup.retry();
  assert.equal((await f.setup.settled()).status, "ready");
  assert.deepEqual(f.requests.map(request => request.url), [f.runtime.url, f.model.url, f.model.url]);
  assert.equal(f.activated[1].executable, f.activated[0].executable);
  f.setup.setEnabled(false); await f.setup.settled();
  assert.deepEqual(await fs.readFile(f.activated[0].model), f.modelData);
});

test("corrupt managed model of the correct size is replaced, without redownloading the runtime", async t => {
  const f = await fixture(t); f.setup.setEnabled(true); await f.setup.settled();
  await fs.writeFile(f.activated[0].model, Buffer.alloc(f.model.bytes));
  f.setup.retry(); assert.equal((await f.setup.settled()).status, "ready");
  assert.equal(f.requests.length, 3);
  assert.equal(f.requests.at(-1).url, f.model.url);
  assert.deepEqual(await fs.readFile(f.activated.at(-1).model), f.modelData);
});

test("interrupted model downloads resume using a validated Content-Range", async t => {
  const f = await fixture(t);
  let interrupted = false;
  const half = Math.floor(f.model.bytes / 2);
  f.setTransport(async (url, init) => {
    if (url === f.runtime.url) return new Response(f.runtimeData);
    if (!interrupted) {
      interrupted = true; let sent = false;
      return new Response(new ReadableStream({ async pull(controller) {
        if (!sent) { sent = true; controller.enqueue(f.modelData.subarray(0, half)); }
        else { await new Promise(resolve => setTimeout(resolve, 10)); controller.error(new Error("Connection lost")); }
      } }));
    }
    assert.equal(init.headers.Range, `bytes=${half}-`);
    return new Response(f.modelData.subarray(half), { status: 206, headers: { "content-range": `bytes ${half}-${f.model.bytes - 1}/${f.model.bytes}` } });
  });
  f.setup.setEnabled(true); assert.equal((await f.setup.settled()).status, "error");
  assert.equal((await fs.stat(path.join(f.root, "ai", f.model.name + ".part"))).size, half);
  f.setFree(f.model.bytes - half + 32); f.setup.retry();
  assert.equal((await f.setup.settled()).status, "ready");
  assert.equal(f.requests.at(-1).range, `bytes=${half}-`);
});

test("range rejection rechecks full-download space before making a replacement request", async t => {
  const f = await fixture(t);
  await fs.mkdir(path.join(f.root, "ai"), { recursive: true });
  const partial = path.join(f.root, "ai", f.model.name + ".part"), half = f.model.bytes / 2;
  await fs.writeFile(partial, f.modelData.subarray(0, half));
  let checks = 0, calls = 0;
  await assert.rejects(downloadAsset(f.model, partial, new AbortController().signal, async () => {
    calls++; return new Response(f.modelData); // Server ignores Range.
  }, () => {}, async () => { checks++; throw new Error("Not enough disk space"); }), /Not enough disk space/);
  assert.equal(calls, 1); assert.equal(checks, 1);
  await assert.rejects(fs.stat(partial), { code: "ENOENT" });
});

test("checksum failures discard the corrupt partial and retry from the beginning", async t => {
  const f = await fixture(t);
  f.setTransport(async url => new Response(url === f.runtime.url ? f.runtimeData : Buffer.alloc(f.model.bytes)));
  f.setup.setEnabled(true); const state = await f.setup.settled();
  assert.equal(state.status, "error"); assert.match(state.error, /checksum/);
  await assert.rejects(fs.stat(path.join(f.root, "ai", f.model.name + ".part")), { code: "ENOENT" });
  f.setTransport(null); f.setup.retry(); assert.equal((await f.setup.settled()).status, "ready");
});

test("space is checked again before extraction and a verified archive is reused on retry", async t => {
  const f = await fixture(t);
  f.setTransport(async url => { if (url === f.runtime.url) { f.setFree(0); return new Response(f.runtimeData); } return new Response(f.modelData); });
  f.setup.setEnabled(true); assert.equal((await f.setup.settled()).status, "error");
  assert.equal(f.requests.length, 1);
  assert.ok(await fs.stat(path.join(f.root, "ai", f.runtime.name)));
  assert.equal(f.states.some(state => state.status === "extracting"), false);
  f.setFree(f.runtime.installedBytes + f.model.bytes + 32); f.setup.retry();
  assert.equal((await f.setup.settled()).status, "ready");
  assert.equal(f.requests.length, 2); assert.equal(f.requests.at(-1).url, f.model.url);
});

test("disable during verification or extraction retains downloads for the next enable", async t => {
  for (const stage of ["verifying", "extracting"]) {
    const f = await fixture(t); let disabled = false;
    f.setup.onChange = state => { f.states.push(state); if (!disabled && state.status === stage) { disabled = true; f.setup.setEnabled(false); } };
    f.setup.setEnabled(true); await f.setup.settled(); await f.setup.settled();
    assert.equal(f.setup.snapshot().status, "disabled");
    assert.equal(f.activated.length, 0);
    assert.ok((await fs.readdir(path.join(f.root, "ai"))).length > 0);
    f.setup.setEnabled(true); assert.equal((await f.setup.settled()).status, "ready");
  }
});

test("clear during verification or extraction aborts setup and removes every managed file", async t => {
  for (const stage of ["verifying", "extracting"]) {
    const f = await fixture(t); let cleared = false;
    f.setup.onChange = state => { f.states.push(state); if (!cleared && state.status === stage) { cleared = true; f.setup.clearFiles(); } };
    f.setup.setEnabled(true); await f.setup.settled(); await f.setup.settled();
    assert.equal(f.setup.snapshot().status, "disabled");
    assert.equal(f.setup.snapshot().enabled, false);
    assert.equal(f.activated.length, 0);
    await assert.rejects(fs.stat(path.join(f.root, "ai")), { code: "ENOENT" });
  }
});

test("rapid off/on and disabled startup retain completed downloads without network access", async t => {
  const f = await fixture(t); f.setup.setEnabled(true); await f.setup.settled();
  let stopped = false;
  f.setupOptions.stopRuntime = async () => { await tick(); stopped = true; };
  f.setup.setEnabled(false); f.setup.setEnabled(true); await f.setup.settled();
  assert.equal(stopped, true); assert.equal(f.setup.snapshot().status, "ready");
  assert.equal(f.requests.length, 2, "both assets are reused");
  f.setup.setEnabled(false); await f.setup.settled();
  f.setFree(0);
  const reopened = new AISetup(f.root, f.setupOptions);
  t.after(() => reopened.close());
  reopened.setEnabled(false); assert.equal((await reopened.settled()).status, "disabled");
  assert.deepEqual(await fs.readFile(f.activated[0].model), f.modelData);
  reopened.setEnabled(true); assert.equal((await reopened.settled()).status, "ready");
  assert.equal(f.requests.length, 2);
});

test("explicit clear shuts AI off, waits for runtime shutdown, and forces a fresh download on enable", async t => {
  const f = await fixture(t); f.setup.setEnabled(true); await f.setup.settled();
  let release;
  f.setupOptions.stopRuntime = () => new Promise(resolve => { release = resolve; });
  const clearing = f.setup.clearFiles();
  assert.equal(clearing.enabled, false); assert.equal(clearing.status, "removing");
  await tick();
  assert.deepEqual(await fs.readFile(f.activated[0].model), f.modelData);
  release(); assert.equal((await f.setup.settled()).status, "disabled");
  assert.equal(f.setup.snapshot().required_free_bytes, f.required);
  await assert.rejects(fs.stat(path.join(f.root, "ai")), { code: "ENOENT" });
  f.setupOptions.stopRuntime = async () => {};
  f.setup.setEnabled(true); assert.equal((await f.setup.settled()).status, "ready");
  assert.equal(f.requests.length, 4);
  f.setup.clearFiles(); f.setup.setEnabled(true);
  assert.equal((await f.setup.settled()).status, "ready");
  assert.equal(f.requests.length, 6, "queued enable waits for explicit cleanup before reinstalling");
});

test("clearing files while AI is already off removes cached files and is idempotent", async t => {
  const f = await fixture(t);
  await fs.mkdir(path.join(f.root, "ai"), { recursive: true });
  await fs.writeFile(path.join(f.root, "ai", "cached.part"), "leftover");
  f.setup.setEnabled(false); await f.setup.settled();
  assert.equal(await fs.readFile(path.join(f.root, "ai", "cached.part"), "utf8"), "leftover");
  for (let i = 0; i < 2; i++) {
    f.setup.clearFiles(); assert.equal((await f.setup.settled()).status, "disabled");
    await assert.rejects(fs.stat(path.join(f.root, "ai")), { code: "ENOENT" });
  }
  assert.equal(f.requests.length, 0);
});

test("failed cleanup reports an error and must finish before the next enable", async t => {
  const f = await fixture(t); f.setup.setEnabled(true); await f.setup.settled();
  let fail = true;
  f.setupOptions.stopRuntime = async () => { if (fail) throw Object.assign(new Error("locked"), { code: "EACCES" }); };
  f.setup.clearFiles(); assert.equal((await f.setup.settled()).status, "error");
  assert.match(f.setup.snapshot().error, /permissions/);
  f.setup.setEnabled(true); assert.equal((await f.setup.settled()).status, "error");
  assert.equal(f.requests.length, 2);
  fail = false; f.setup.retry(); assert.equal((await f.setup.settled()).status, "ready");
  assert.equal(f.requests.length, 4);
});

test("unsupported platforms do not attempt downloads", async t => {
  const f = await fixture(t, { runtime: undefined, platform: "unsupported-platform" });
  f.setup.setEnabled(true);
  assert.equal((await f.setup.settled()).status, "error"); assert.match(f.setup.snapshot().error, /platform/);
  assert.equal(f.requests.length, 0);
  f.setup.setEnabled(false); assert.equal((await f.setup.settled()).status, "disabled");
});

test("runtime extraction rejects external symlinks before writing any archive contents", { skip: process.platform === "win32" }, async t => {
  const f = await fixture(t);
  await fs.symlink(path.join(f.base, "outside"), path.join(f.source, "escape"));
  const archive = path.join(f.base, "unsafe.tar.gz"), destination = path.join(f.base, "extract");
  await tar.c({ gzip: true, file: archive, cwd: f.source }, ["escape", "llama-server"]);
  await fs.mkdir(destination);
  await assert.rejects(extractRuntime(f.runtime, archive, destination, new AbortController().signal), /symbolic link/);
  assert.deepEqual(await fs.readdir(destination), []);
});

test("runtime extraction preserves internal shared-library symlink chains", { skip: process.platform === "win32" }, async t => {
  const f = await fixture(t);
  await fs.symlink("libllama.dylib", path.join(f.source, "libllama.1.dylib"));
  await fs.symlink("libllama.1.dylib", path.join(f.source, "libllama-current.dylib"));
  const archive = path.join(f.base, "links.tar.gz"), destination = path.join(f.base, "extract");
  await tar.c({ gzip: true, file: archive, cwd: f.source }, ["llama-server", "libllama.dylib", "libllama.1.dylib", "libllama-current.dylib"]);
  await fs.mkdir(destination);
  await extractRuntime(f.runtime, archive, destination, new AbortController().signal);
  assert.equal(await fs.readFile(path.join(destination, "libllama-current.dylib"), "utf8"), "runtime library");
});

async function holdModelDownload(f) {
  f.setTransport(async (url, init) => {
    if (url === f.runtime.url) return new Response(f.runtimeData);
    return new Response(new ReadableStream({ start(controller) {
      controller.enqueue(f.modelData.subarray(0, f.model.bytes / 2));
      init.signal.addEventListener("abort", () => controller.error(init.signal.reason), { once: true });
    } }));
  });
  f.setup.setEnabled(true);
  const deadline = Date.now() + 3000;
  while (!f.states.some(state => state.component === "model" && state.received_bytes > 0)) {
    if (Date.now() > deadline) throw new Error("Download did not begin");
    await tick();
  }
}

test("disabling during a streamed download cancels the stream and resumes the retained partial on enable", async t => {
  const f = await fixture(t); await holdModelDownload(f);
  f.setup.setEnabled(false); const result = await f.setup.settled();
  assert.equal(result.status, "disabled");
  assert.equal(f.activated.length, 0);
  const partial = path.join(f.root, "ai", f.model.name + ".part");
  assert.equal((await fs.stat(partial)).size, f.model.bytes / 2);
  await tick(); assert.equal((await fs.stat(partial)).size, f.model.bytes / 2);
  f.setTransport(null); f.setup.setEnabled(true);
  assert.equal((await f.setup.settled()).status, "ready");
  assert.equal(f.requests.at(-1).range, `bytes=${f.model.bytes / 2}-`);
  assert.equal(f.requests.filter(request => request.url === f.runtime.url).length, 1);
});

test("clearing during a streamed download cancels the stream and removes partial and completed files", async t => {
  const f = await fixture(t); await holdModelDownload(f);
  f.setup.clearFiles(); const result = await f.setup.settled();
  assert.equal(result.status, "disabled");
  assert.equal(result.enabled, false);
  assert.equal(f.activated.length, 0);
  await assert.rejects(fs.stat(path.join(f.root, "ai")), { code: "ENOENT" });
  await tick(); await assert.rejects(fs.stat(path.join(f.root, "ai")), { code: "ENOENT" });
});

test("app shutdown retains a resumable partial and next enabled startup completes it", async t => {
  const f = await fixture(t); await holdModelDownload(f); await f.setup.close();
  const partial = path.join(f.root, "ai", f.model.name + ".part");
  const bytes = (await fs.stat(partial)).size;
  assert.equal(bytes, f.model.bytes / 2);
  f.setTransport(null);
  const reopened = new AISetup(f.root, f.setupOptions);
  t.after(() => reopened.close());
  reopened.setEnabled(true); assert.equal((await reopened.settled()).status, "ready");
  assert.equal(f.requests.at(-1).range, `bytes=${bytes}-`);
  assert.equal(f.requests.filter(request => request.url === f.runtime.url).length, 1);
});
