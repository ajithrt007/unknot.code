const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { RoslynWorker, WorkerCrashError } = require("../dist-electron/bridge.js");
test("NDJSON client waits for batch handlers, recovers from child crash and closes", { timeout: 30000 }, async t => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "codegraph-protocol-"));
  const script = path.join(temp, "worker");
  await fs.writeFile(script, `#!/usr/bin/env node
const input = require("node:readline").createInterface({input:process.stdin});
const send = x => process.stdout.write(JSON.stringify({version:1,...x})+"\\n");
send({type:"ready",sdk:"10.0",framework:"fake"});
input.on("line",line=>{
  const r=JSON.parse(line);
  if(r.type==="shutdown") process.exit(0);
  if(r.type!=="index") return;
  if(r.root_path==="crash") { process.stdout.write('{"version":1'); process.exit(1); }
  const base={request_id:r.request_id,project_id:r.project_id};
  send({...base,type:"node_batch",scope_key:"a",items:[]});
  send({...base,type:"index_complete",change_seq:r.change_seq,nodes:0,edges:0});
});
`);
  await fs.chmod(script, 0o755);
  const previous = process.env.CODEGRAPH_ROSLYN_BRIDGE;
  process.env.CODEGRAPH_ROSLYN_BRIDGE = script;
  const client = new RoslynWorker([]);
  t.after(async () => {
    await client.close();
    if (previous === undefined) delete process.env.CODEGRAPH_ROSLYN_BRIDGE; else process.env.CODEGRAPH_ROSLYN_BRIDGE = previous;
    await fs.rm(temp, { recursive: true, force: true });
  });
  const request = { version:1,type:"index",request_id:"a",project_id:"test",root_path:"okay",full_index:true,changed_paths:[],change_seq:1 };
  let release, completed = false;
  const gate = new Promise(resolve => release = resolve);
  const events = [];
  const indexing = client.index(request, async event => { events.push(event.type); if(event.type==="node_batch") await gate; }).then(() => completed = true);
  for (let i=0; i<200 && !events.length; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(events, ["node_batch"]); assert.equal(completed, false);
  release(); await indexing; assert.deepEqual(events, ["node_batch","index_complete"]);
  await assert.rejects(client.index({...request,request_id:"b",root_path:"crash"}, async()=>{}), WorkerCrashError);
  await client.index({...request,request_id:"c"}, async()=>{});
});
