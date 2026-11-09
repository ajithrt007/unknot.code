const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");
const tick = () => new Promise(resolve => setImmediate(resolve));
function deferred() { let resolve; const promise = new Promise(done => resolve = done); return { promise, resolve }; }
function fixture(t) {
  const slots = [], effects = []; let index = 0, dirty = true, value;
  const same = (a,b) => a && b && a.length === b.length && a.every((item,i)=>Object.is(item,b[i]));
  const react = {
    useState(initial) { const slot = slots[index] ??= {value:initial}; index++; return [slot.value,next=>{slot.value=typeof next==="function"?next(slot.value):next;dirty=true;}]; },
    useRef(initial) { const slot = slots[index] ??= {current:initial}; index++; return slot; },
    useCallback(callback,deps) { const slot=slots[index]??={};index++;if(!same(slot.deps,deps)){slot.deps=deps;slot.callback=callback;}return slot.callback; },
    useEffect(callback,deps) { const slot=slots[index]??={};index++;if(!same(slot.deps,deps)){slot.deps=deps;effects.push(()=>{slot.cleanup?.();slot.cleanup=callback();});} },
  };
  const initial = deferred(); let listener;
  const handlers = { check: async()=>({status:"up-to-date",app_version:"3.3.0"}), download:async()=>({status:"downloaded",app_version:"3.3.0",version:"3.3.1"}), install:async()=>{} };
  const backend = { getUpdateState:()=>initial.promise,onUpdateState:fn=>{listener=fn;return()=>{listener=null;};},checkUpdates:()=>handlers.check(),downloadUpdate:()=>handlers.download(),installUpdate:()=>handlers.install() };
  const exports = {};
  const compiled = ts.transpileModule(fs.readFileSync(path.join(__dirname,"../../src/updater/useUpdater.ts"),"utf8"),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020}}).outputText;
  new Function("exports","require",compiled)(exports,name=>name==="react"?react:{backend});
  const flush = () => { for(let n=0;dirty||effects.length;n++){assert.ok(n<100);if(dirty){dirty=false;index=0;value=exports.useUpdater(false);}effects.splice(0).forEach(effect=>effect());}return value; };
  flush(); t.after(()=>slots.forEach(slot=>slot.cleanup?.()));
  return {initial,handlers,flush,emit:state=>listener?.(state)};
}
test("late update snapshots cannot overwrite newer download progress", async t => {
  const f=fixture(t);
  f.emit({status:"downloading",app_version:"3.3.0",version:"3.3.1",progress:45});
  f.initial.resolve({status:"idle",app_version:"3.3.0"});await tick();
  assert.equal(f.flush().status,"downloading");assert.equal(f.flush().progress,45);
  const pending=deferred();f.handlers.check=()=>pending.promise;
  const check=f.flush().checkForUpdates();
  f.emit({status:"downloaded",app_version:"3.3.0",version:"3.3.1",progress:100});
  pending.resolve({status:"available",app_version:"3.3.0",version:"3.3.1"});await check;
  assert.equal(f.flush().status,"downloaded");
});
test("IPC failures surface in the update UI without unhandled rejections", async t => {
  const f=fixture(t);f.initial.resolve({status:"idle",app_version:"3.3.0"});await tick();
  f.handlers.check=async()=>{throw new Error("disconnected");};
  await f.flush().checkForUpdates();assert.equal(f.flush().status,"error");assert.match(f.flush().error,/Could not check/);
  f.handlers.install=async()=>{throw new Error("not ready");};
  await f.flush().restartNow();assert.match(f.flush().error,/Could not restart/);
});
