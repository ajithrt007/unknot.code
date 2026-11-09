import { createReadStream, promises as fs } from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import * as tar from "tar";
import extractZip from "extract-zip";
import type { AIAsset } from "./aiAssets";

export async function fileHash(file: string, signal: AbortSignal): Promise<string> {
  const hash = createHash("sha256");
  signal.throwIfAborted();
  const stream = createReadStream(file, { signal });
  const closed = new Promise<void>(resolve => stream.once("close", resolve));
  try { for await (const chunk of stream) hash.update(chunk); }
  finally { stream.destroy(); await closed; }
  return hash.digest("hex");
}

export async function fileSize(file: string): Promise<number> {
  try { const stat = await fs.lstat(file); return stat.isFile() ? stat.size : 0; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0; throw error; }
}

export async function downloadAsset(asset: AIAsset, partial: string, signal: AbortSignal, fetcher: typeof fetch,
  progress: (received: number) => void, checkSpace: () => Promise<void>): Promise<void> {
  let offset = await fileSize(partial);
  if (offset > asset.bytes) { await fs.rm(partial, { force: true }); offset = 0; await checkSpace(); }
  if (offset === asset.bytes) { progress(offset); return; }
  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  let timer: ReturnType<typeof setTimeout>;
  const touch = () => { clearTimeout(timer); timer = setTimeout(() => controller.abort(new Error("Download stalled. Check your connection and retry.")), 60000); };
  let response: Response | undefined;
  try {
    signal.throwIfAborted(); touch();
    response = await fetcher(asset.url, { signal: controller.signal, headers: offset ? { Range: `bytes=${offset}-` } : {} });
    if (offset && (response.status !== 206 || !response.headers.get("content-range")?.startsWith(`bytes ${offset}-`)
      || !response.headers.get("content-range")?.endsWith(`/${asset.bytes}`))) {
      await response.body?.cancel();
      await fs.rm(partial, { force: true }); offset = 0;
      await checkSpace(); signal.throwIfAborted(); touch();
      response = await fetcher(asset.url, { signal: controller.signal });
    }
    if (response.status !== (offset ? 206 : 200) || !response.body) throw new Error(`Download failed (HTTP ${response.status}). Retry setup.`);
    const length = response.headers.get("content-length");
    if (length !== null && Number(length) !== asset.bytes - offset) throw new Error("Download size does not match the expected file. Retry setup.");
    const handle = await fs.open(partial, offset ? "a" : "w", 0o600);
    const reader = response.body.getReader();
    let received = offset, lastUpdate = 0;
    try {
      progress(received);
      while (true) {
        signal.throwIfAborted();
        const { value, done } = await reader.read();
        if (done) break;
        touch(); received += value.length;
        if (received > asset.bytes) throw new Error("Downloaded file exceeds its expected size. Retry setup.");
        await handle.writeFile(value);
        if (Date.now() - lastUpdate >= 100) { progress(received); lastUpdate = Date.now(); }
      }
      if (received !== asset.bytes) throw new Error("Download was interrupted. Retry to resume it.");
      progress(received);
    } finally { await reader.cancel().catch(() => undefined); await handle.close(); }
  } finally {
    clearTimeout(timer!); signal.removeEventListener("abort", abort);
    if (response?.body && !response.body.locked) await response.body.cancel().catch(() => undefined);
  }
}

function safePath(name: string): void {
  if (name.includes("\\") || path.posix.isAbsolute(name) || /^[a-z]:/i.test(name)
    || path.posix.normalize(name).split("/").includes("..")) throw new Error("Runtime archive contains a path outside its installation directory.");
}

export async function extractRuntime(asset: AIAsset, archive: string, directory: string, signal: AbortSignal): Promise<string> {
  let unpacked = 0;
  const entry = (name: string, size: number) => {
    signal.throwIfAborted(); safePath(name); unpacked += size;
    if (unpacked > asset.installedBytes) throw new Error("Runtime archive exceeds its estimated installation size.");
  };
  if (asset.archive === "zip") {
    await extractZip(archive, { dir: directory, onEntry: item => {
      entry(item.fileName, item.uncompressedSize);
      if (((item.externalFileAttributes >>> 16) & 0o170000) === 0o120000) throw new Error("Runtime ZIP contains an unexpected symbolic link.");
    } });
  } else {
    // Validate all paths and links before extraction, preserving in-directory dylib links.
    const invalid: string[] = [];
    const links: { name: string; target: string; symbolic: boolean }[] = [];
    await tar.t({ file: archive, strict: true, onReadEntry: item => {
      try {
        entry(item.path, item.size);
        if (item.type === "SymbolicLink") {
          const link = item.linkpath ?? "";
          if (!link || path.posix.isAbsolute(link) || /^[a-z]:/i.test(link)) throw new Error("Runtime archive contains an external symbolic link.");
          safePath(path.posix.join(path.posix.dirname(item.path), link));
          links.push({ name: item.path, target: link, symbolic: true });
        } else if (item.type === "Link") {
          safePath(item.linkpath ?? "");
          links.push({ name: item.path, target: item.linkpath!, symbolic: false });
        } else if (!["File", "OldFile", "Directory"].includes(item.type)) throw new Error("Runtime archive contains an unsupported entry.");
      } catch (error) { invalid.push((error as Error).message); }
    } });
    if (invalid.length) throw new Error(invalid[0]);
    signal.throwIfAborted();
    // Recent tar versions reject symlink-to-symlink chains found in official dylib
    // bundles. Extract regular files first, then create the validated links ourselves.
    await tar.x({ file: archive, cwd: directory, strict: true, preservePaths: false,
      filter: (_name, item) => !("type" in item) || item.type !== "SymbolicLink" && item.type !== "Link" });
    for (const link of links) {
      signal.throwIfAborted();
      const destination = path.join(directory, link.name);
      await fs.mkdir(path.dirname(destination), { recursive: true });
      if (link.symbolic) await fs.symlink(link.target, destination);
      else await fs.link(path.join(directory, link.target), destination);
    }
  }
  signal.throwIfAborted();
  const matches: string[] = [];
  async function find(folder: string): Promise<void> {
    for (const item of await fs.readdir(folder, { withFileTypes: true })) {
      const file = path.join(folder, item.name);
      if (item.isDirectory()) await find(file);
      else if (item.isFile() && item.name === asset.executable) matches.push(file);
    }
  }
  await find(directory);
  if (matches.length !== 1) throw new Error("Runtime archive does not contain one llama-server executable.");
  if (process.platform !== "win32") await fs.chmod(matches[0], 0o755);
  return matches[0];
}
