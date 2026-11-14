const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { createHash } = require("node:crypto");
const yaml = require("js-yaml");
const { collect } = require("../../../../scripts/collect-release-assets.cjs");
const version = require("../../package.json").version;
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),"unknot-release-"));
  t.after(() => fs.rmSync(root,{recursive:true,force:true}));
  for (const [name,manifest,file] of [
    ["release-mac-arm64","latest-mac.yml",`UnKnot-Code-${version}-mac-arm64.zip`],
    ["release-mac-x64","latest-mac.yml",`UnKnot-Code-${version}-mac-x64.zip`],
    ["release-win-x64","latest.yml",`UnKnot-Code-${version}-win-x64-setup.exe`],
    ["release-linux-x64","latest-linux.yml",`UnKnot-Code-${version}-linux-x64.AppImage`],
  ]) {
    const directory = path.join(root,name); fs.mkdirSync(directory);
    const payload = Buffer.from(name); fs.writeFileSync(path.join(directory,file),payload);
    fs.writeFileSync(path.join(directory,manifest),yaml.dump({version,files:[{url:file,sha512:createHash("sha512").update(payload).digest("base64"),size:payload.length}]}));
  }
  return {root,output:path.join(root,"collected")};
}
test("release collection preserves both Mac architectures and all three update feeds", t => {
  const f=fixture(t); const manifests=collect(f.root,f.output);
  assert.deepEqual(manifests,["latest-mac.yml","latest.yml","latest-linux.yml"]);
  const mac=yaml.load(fs.readFileSync(path.join(f.output,"latest-mac.yml"),"utf8"));
  assert.equal(mac.files.length,2);
  assert.ok(mac.files.some(file=>file.url.includes("arm64")));
  assert.ok(mac.files.some(file=>file.url.includes("x64")));
  assert.equal(fs.readdirSync(f.output).length,7);
});
test("partial builds and corrupt payloads cannot produce a release", t => {
  const incomplete=fixture(t); fs.rmSync(path.join(incomplete.root,"release-win-x64"),{recursive:true});
  assert.throws(()=>collect(incomplete.root,incomplete.output),/Missing release-win/);
  const corrupt=fixture(t); const dir=path.join(corrupt.root,"release-linux-x64");
  const file=fs.readdirSync(dir).find(name=>name.endsWith("AppImage")); fs.writeFileSync(path.join(dir,file),"corrupt");
  assert.throws(()=>collect(corrupt.root,corrupt.output),/checksum\/size mismatch/);
});
