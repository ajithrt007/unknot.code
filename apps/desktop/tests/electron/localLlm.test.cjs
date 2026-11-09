const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { LocalLlm } = require("../../dist-electron/localLlm.js");
const tick = () => new Promise(resolve => setTimeout(resolve, 15));
async function until(predicate) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) { if (await predicate()) return; await tick(); }
  throw new Error("Timed out waiting for fake llama-server");
}
const context = name => ({ graph: { methods: {}, edges: [] }, method: `void ${name}() {}`, file: `class C { void ${name}() {} }` });

async function fixture(t, config = {}, options = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "unknot-llm-"));
  const executable = process.execPath;
  const script = path.join(root, "fake-llama-server.cjs");
  const model = path.join(root, "model.gguf");
  const log = model + ".log";
  await fs.writeFile(model, JSON.stringify(config));
  await fs.writeFile(script, `const fs = require("node:fs");
const http = require("node:http");
const args = process.argv.slice(2);
const arg = name => args[args.indexOf(name) + 1];
const model = arg("-m");
const config = () => JSON.parse(fs.readFileSync(model, "utf8"));
const log = event => fs.appendFileSync(model + ".log", JSON.stringify(event) + "\\n");
let active = 0;
const server = http.createServer(async (request, response) => {
  if(request.headers.authorization !== "Bearer " + arg("--api-key")) { response.writeHead(401).end(); return; }
  const cfg = config();
  if(request.url === "/health") {
    log({event:"/health"});
    if(cfg.healthHang) return;
    response.writeHead(cfg.unready ? 503 : 200).end("{}"); return;
  }
  let data = "";
  for await(const chunk of request) data += chunk;
  const body = JSON.parse(data);
  log({event:request.url, body});
  response.setHeader("Content-Type", "application/json");
  if(request.url === "/apply-template") response.end(JSON.stringify({prompt:JSON.stringify(body.messages)}));
  else if(request.url === "/tokenize") response.end(JSON.stringify({tokens:Array(cfg.tokens || 40).fill(1)}));
  else if(request.url === "/completion") {
    if(cfg.crash) { process.exit(9); return; }
    active++; log({event:"active",active});
    let closed = false;
    response.on("close", () => { if(!closed) { closed = true; active--; log({event:"closed",active}); } });
    if(cfg.hang) return;
    setTimeout(() => {
      response.end(JSON.stringify({content:cfg.output || JSON.stringify({lines:["Calls the helper.","Returns its result."]}),stop_type:cfg.finish || "eos"}));
    }, cfg.delay || 0);
  } else response.writeHead(404).end();
});
if(config().handleTerm !== false) process.on("SIGTERM", () => { log({event:"terminate"}); if(!config().ignoreTerm) process.exit(0); });
setTimeout(() => server.listen(Number(arg("--port")), arg("--host"), () => log({event:"spawn",args})), config().listenDelay || 0);
`);
  const runtimeOptions = { executable, argsPrefix: [script], model, ...options };
  const llm = new LocalLlm(runtimeOptions);
  llm.setEnabled(true);
  t.after(async () => { await llm.close(); await fs.rm(root, { recursive: true, force: true }); });
  const events = async () => (await fs.readFile(log, "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map(JSON.parse);
  const set = patch => fs.writeFile(model, JSON.stringify({ ...config, ...patch }));
  return { llm, root, model, events, set, runtimeOptions };
}

function explain(llm, id, selection = false, prepare = async () => context(id), verify = async () => {}) {
  return llm.explain(1, id, selection, prepare, verify);
}

test("legacy environment paths are ignored; managed runtime configuration remains lazy", async t => {
  const old = [process.env.UNKNOT_CODE_LLAMA_SERVER, process.env.UNKNOT_CODE_LLM_MODEL];
  t.after(() => {
    for (const [key, value] of [["UNKNOT_CODE_LLAMA_SERVER", old[0]], ["UNKNOT_CODE_LLM_MODEL", old[1]]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  const f = await fixture(t);
  process.env.UNKNOT_CODE_LLAMA_SERVER = f.runtimeOptions.executable;
  process.env.UNKNOT_CODE_LLM_MODEL = f.model;
  const unconfigured = new LocalLlm();
  t.after(() => unconfigured.close());
  assert.deepEqual(await unconfigured.status(), { enabled: false, error: null });
  unconfigured.setEnabled(true);
  const status = await unconfigured.status();
  assert.equal(status.enabled, true); assert.match(status.error, /runtime is unavailable.*Retry setup in Settings/);
  assert.deepEqual(await f.llm.status(), { enabled: true, error: null });
  assert.deepEqual(await f.events(), []);
  await f.llm.close();
  assert.equal((await explain(f.llm, "closed")).error.code, "runtime");
});

test("single startup, serial inference, selection priority and bounded cache", async t => {
  const f = await fixture(t, { delay: 60 });
  const first = explain(f.llm, "first");
  const method = explain(f.llm, "method");
  const selected = explain(f.llm, "selected", true);
  const results = await Promise.all([first, method, selected]);
  assert.ok(results.every(result => result.lines?.length === 2));
  let events = await f.events();
  assert.equal(events.filter(event => event.event === "spawn").length, 1);
  const calls = events.filter(event => event.event === "/completion");
  assert.match(calls[0].body.prompt, /first/);
  assert.match(calls[0].body.grammar, /sentence ws "," ws sentence/);
  assert.match(calls[0].body.grammar, /character\{1,600\}/);
  assert.equal(calls[0].body.n_predict, 256);
  assert.match(calls[1].body.prompt, /selected/);
  assert.match(calls[2].body.prompt, /method/);
  assert.ok(events.filter(event => event.event === "active").every(event => event.active === 1));
  const args = events.find(event => event.event === "spawn").args;
  assert.equal(args[args.indexOf("--ctx-size") + 1], "8192");
  assert.equal(args[args.indexOf("--parallel") + 1], "1");
  assert.equal(args[args.indexOf("--host") + 1], "127.0.0.1");
  assert.ok(args.includes("--no-context-shift"));
  await explain(f.llm, "repeat", false, async () => context("first"));
  assert.equal((await f.events()).filter(event => event.event === "/completion").length, 3);
  await explain(f.llm, "changed", false, async () => ({ ...context("first"), method: "void first() { changed(); }" }));
  assert.equal((await f.events()).filter(event => event.event === "/completion").length, 4);
  await f.set({ delay: 0 });
  for (let i = 0; i < 100; i++) assert.ok((await explain(f.llm, `entry-${i}`)).lines);
  const count = (await f.events()).filter(event => event.event === "/completion").length;
  await explain(f.llm, "recent", false, async () => context("entry-99"));
  assert.equal((await f.events()).filter(event => event.event === "/completion").length, count);
  await explain(f.llm, "evicted", false, async () => context("first"));
  assert.equal((await f.events()).filter(event => event.event === "/completion").length, count + 1);
});

test("cancels queued and active calls by owner without terminating resident model", async t => {
  const f = await fixture(t, { delay: 200 });
  const active = explain(f.llm, "active");
  const queued = explain(f.llm, "queued");
  await until(async () => (await f.events()).some(event => event.event === "/completion"));
  f.llm.cancel(2, "active"); // Another renderer cannot cancel this owner's request.
  f.llm.cancel(1, "queued");
  assert.equal((await queued).error.code, "cancelled");
  f.llm.cancelOwner(1);
  assert.equal((await active).error.code, "cancelled");
  const result = await explain(f.llm, "after");
  assert.ok(result.lines);
  const events = await f.events();
  assert.equal(events.filter(event => event.event === "spawn").length, 1);
  assert.equal(events.filter(event => event.event === "/completion").length, 2);
});

test("startup failure, cancellation during startup, and shutdown while loading", async t => {
  const cancelled = await fixture(t, { unready: true, listenDelay: 400 }, { shutdownMs: 100 });
  const first = explain(cancelled.llm, "cancel-start");
  await until(async () => (await cancelled.events()).some(event => event.event === "/health"));
  cancelled.llm.cancel(1, "cancel-start");
  assert.equal((await first).error.code, "cancelled");
  await cancelled.llm.close();

  // A deliberately short deadline belongs only to the failure case. Cold
  // process startup on CI must not decide the cancellation/recovery results.
  const f = await fixture(t, { unready: true }, { startupMs: 250, shutdownMs: 100 });
  const timeout = await explain(f.llm, "timeout-start");
  assert.equal(timeout.error.code, "timeout");
  delete f.runtimeOptions.startupMs;
  await f.set({ unready: false, listenDelay: 400 });
  const ready = await explain(f.llm, "ready");
  assert.ok(ready.lines, JSON.stringify(ready));
  for (const handleTerm of [true, false]) {
    await t.test(`shutdown while loading with signal handler ${handleTerm ? "installed" : "absent"}`, async t => {
      const loading = await fixture(t, { healthHang: true, handleTerm }, { shutdownMs: 100 });
      const request = explain(loading.llm, "closing");
      await until(async () => (await loading.events()).some(event => event.event === "/health"));
      const child = loading.llm.child;
      assert.ok(child);
      await loading.llm.close();
      assert.equal((await request).error.code, "cancelled");
      // Windows terminates on SIGTERM without invoking a JavaScript handler;
      // a busy POSIX child can also reach the force-kill deadline.
      assert.equal(loading.llm.child, null);
      assert.equal(child.killed, true);
      assert.ok(child.exitCode !== null || child.signalCode !== null);
      assert.equal((await loading.events()).some(event => event.event === "/completion"), false);
    });
  }
});

test("crash fails queued calls and next request restarts; hung generation times out", async t => {
  const f = await fixture(t, { crash: true });
  const crashing = explain(f.llm, "crash");
  const queued = explain(f.llm, "pending");
  assert.equal((await crashing).error.code, "runtime");
  assert.equal((await queued).error.code, "runtime");
  await f.set({ crash: false });
  assert.ok((await explain(f.llm, "restart")).lines);
  assert.equal((await f.events()).filter(event => event.event === "spawn").length, 2);
  const hung = await fixture(t, { hang: true, ignoreTerm: true }, { generationMs: 150, shutdownMs: 100 });
  assert.equal((await explain(hung.llm, "hang")).error.code, "timeout");
  const child = hung.llm.child;
  await hung.llm.close();
  assert.ok(process.platform === "win32" ? child.killed : child.signalCode === "SIGKILL");
});

test("context limit, malformed output and final source verification", async t => {
  const f = await fixture(t, { tokens: 7809 });
  assert.equal((await explain(f.llm, "large")).error.code, "context_too_large");
  assert.equal((await f.events()).filter(event => event.event === "/completion").length, 0);
  await f.set({ tokens: 7808, output: '{"lines":["Only one."]}' });
  assert.equal((await explain(f.llm, "bad")).error.code, "invalid_output");
  await f.set({ tokens: 40 });
  const { ExplanationError } = require("../../dist-electron/explanationContext.js");
  const stale = await explain(f.llm, "stale", false, async () => context("stale"), async () => { throw new ExplanationError("stale", "Source changed."); });
  assert.equal(stale.error.code, "stale");
  assert.equal(f.llm.cache.size, 0);
});


test("AI defaults off, rejects both request types, and opt-out cancels work without unloading", async t => {
  const f = await fixture(t, { delay: 150 });
  f.llm.setEnabled(false);
  assert.deepEqual(await f.llm.status(), { enabled: false, error: null });
  assert.equal((await explain(f.llm, "off-method")).error.code, "disabled");
  assert.equal((await explain(f.llm, "off-selection", true)).error.code, "disabled");
  assert.deepEqual(await f.events(), []);
  const defaultRuntime = new LocalLlm({ executable: f.llm.executable, model: f.model });
  assert.equal((await explain(defaultRuntime, "default-off")).error.code, "disabled");
  await defaultRuntime.close();
  f.llm.setEnabled(true);
  const active = explain(f.llm, "running");
  const queued = explain(f.llm, "queued-method");
  await until(async () => (await f.events()).some(event => event.event === "/completion"));
  const child = f.llm.child;
  f.llm.setEnabled(false);
  assert.equal((await active).error.code, "disabled");
  assert.equal((await queued).error.code, "disabled");
  assert.equal(f.llm.child, child);
  assert.equal((await explain(f.llm, "still-off", true)).error.code, "disabled");
  f.llm.setEnabled(true);
  assert.ok((await explain(f.llm, "on-again")).lines);
  assert.equal((await f.events()).filter(event => event.event === "spawn").length, 1);
});

test("unload stops startup or inference, releases model files, and permits a fresh configuration", async t => {
  for (const loading of [false, true]) {
    const f = await fixture(t, loading ? { unready: true } : { delay: 500 });
    const pending = explain(f.llm, "before-unload");
    await until(async () => (await f.events()).some(event => event.event === (loading ? "/health" : "/completion")));
    await f.llm.unload();
    assert.equal((await pending).error.code, "disabled");
    assert.equal(f.llm.child, null);
    assert.equal(f.llm.starting, null);
    await f.set({ unready: false, delay: 0 });
    f.llm.configure(f.runtimeOptions); f.llm.setEnabled(true);
    assert.ok((await explain(f.llm, "after-unload")).lines);
    assert.equal((await f.events()).filter(event => event.event === "spawn").length, 2);
  }
});
