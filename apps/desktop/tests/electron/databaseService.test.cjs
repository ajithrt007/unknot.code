const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseService } = require("../../dist-electron/databaseService.js");

test("database service runs registry, graph and diff operations in its worker and persists projects", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unknot-database-service-"));
  let service = new DatabaseService(dir);
  try {
    const project = await service.registry("upsert", "/example/Example.csproj");
    assert.equal((await service.registry("list"))[0].id, project.id);
    assert.equal((await service.graph("state", project.id)).status, "idle");
    assert.deepEqual(await service.graph("roots", project.id), { methods: {}, edges: [] });
    await service.diff("clear", project.id);
    await service.close();
    service = new DatabaseService(dir);
    assert.equal((await service.registry("byId", project.id)).path, project.path);
  } finally {
    await service.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
