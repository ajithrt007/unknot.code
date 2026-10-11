const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const yaml = require(path.resolve(__dirname, "../apps/desktop/node_modules/js-yaml"));
function sha512(file) {
  const hash = createHash("sha512");
  const buffer = Buffer.alloc(1024 * 1024);
  const fd = fs.openSync(file, "r");
  try { let bytes; while ((bytes = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, bytes)); }
  finally { fs.closeSync(fd); }
  return hash.digest("base64");
}
function collect(input, output) {
  const expected = ["release-mac-arm64", "release-mac-x64", "release-win-x64", "release-linux-x64"];
  const manifests = new Map();
  const versions = new Set();
  fs.mkdirSync(output, { recursive: true });
  for (const name of expected) {
    const directory = path.join(input, name);
    if (!fs.existsSync(directory)) throw new Error(`Missing ${name} artifacts`);
    const files = fs.readdirSync(directory);
    const manifestName = name.includes("mac") ? "latest-mac.yml" : name.includes("win") ? "latest.yml" : "latest-linux.yml";
    if (!files.includes(manifestName)) throw new Error(`Missing update manifest in ${name}`);
    for (const file of files) {
      const source = path.join(directory, file);
      if (!fs.statSync(source).isFile()) throw new Error(`Unexpected release directory: ${file}`);
      if (file.endsWith(".yml")) {
        if (file !== manifestName) throw new Error(`Unexpected update channel: ${file}`);
        const metadata = yaml.load(fs.readFileSync(source, "utf8"));
        if (!metadata?.version || !Array.isArray(metadata.files) || !metadata.files.length) throw new Error(`Invalid manifest: ${file}`);
        versions.add(metadata.version);
        for (const entry of metadata.files) {
          if (typeof entry.url !== "string" || path.basename(entry.url) !== entry.url || !entry.sha512 || !files.includes(entry.url)) throw new Error(`Missing or invalid update payload: ${entry.url}`);
          const payload = path.join(directory, entry.url);
          if (sha512(payload) !== entry.sha512 || (entry.size !== undefined && fs.statSync(payload).size !== entry.size)) throw new Error(`Update payload checksum/size mismatch: ${entry.url}`);
        }
        const previous = manifests.get(file);
        manifests.set(file, previous ? { ...previous, files: [...previous.files, ...metadata.files] } : metadata);
      } else {
        const destination = path.join(output, file);
        if (fs.existsSync(destination)) throw new Error(`Duplicate release filename: ${file}`);
        fs.copyFileSync(source, destination);
      }
    }
  }
  const version = require(path.resolve(__dirname, "../apps/desktop/package.json")).version;
  if (versions.size !== 1 || !versions.has(version)) throw new Error("Release manifests do not match the application version.");
  for (const [name, metadata] of manifests) fs.writeFileSync(path.join(output, name), yaml.dump(metadata));
  return [...manifests.keys()];
}
module.exports = { collect };
if (require.main === module) {
  if (!process.argv[2] || !process.argv[3]) throw new Error("Usage: collect-release-assets.cjs <input> <output>");
  console.log(`Collected manifests: ${collect(path.resolve(process.argv[2]), path.resolve(process.argv[3])).join(", ")}`);
}
