import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import type { GitContext } from "./types";

const execute = promisify(execFile);
export async function git(root: string, args: string[]): Promise<string> {
  try {
    const { stdout } = await execute("git", ["-C", root, ...args], {
      encoding: "utf8", maxBuffer: 64 * 1024 * 1024, windowsHide: true,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
    });
    return stdout;
  } catch (error) {
    const failure = error as Error & { stderr?: string };
    throw new Error(failure.stderr?.trim() || failure.message);
  }
}
export async function discoverRepository(input: string): Promise<string | null> {
  let directory = input;
  while (true) {
    try {
      if (!(await fs.stat(directory)).isDirectory()) directory = path.dirname(directory);
      return path.normalize((await git(directory, ["rev-parse", "--show-toplevel"])).trim());
    } catch {
      const parent = path.dirname(directory);
      if (parent === directory) return null;
      directory = parent;
    }
  }
}
export async function gitContext(root: string): Promise<GitContext> {
  const [branch, head, refs, gitDir] = await Promise.all([
    git(root, ["symbolic-ref", "--quiet", "--short", "HEAD"]).then(s => s.trim(), () => null),
    git(root, ["rev-parse", "--verify", "HEAD^{commit}"]).then(s => s.trim(), () => null),
    git(root, ["for-each-ref", "--format=%(refname)%09%(upstream)%09%(symref)%09%(objectname)", "refs/heads", "refs/remotes"]),
    git(root, ["rev-parse", "--absolute-git-dir"]).then(s => s.trim()),
  ]);
  const branches = refs.trim().split("\n").filter(Boolean).flatMap(line => {
    const [ref, upstream, symbolic, oid] = line.split("\t");
    if (symbolic) return [];
    const local = ref.startsWith("refs/heads/");
    const short = ref.slice(local ? 11 : 13);
    const slash = short.indexOf("/");
    return [{ ref, oid, upstream: upstream || null, group: local ? "Local" : short.slice(0, slash), name: local ? short : short.slice(slash + 1) }];
  });
  let operation: string | null = null;
  for (const name of ["MERGE_HEAD", "rebase-merge", "rebase-apply", "CHERRY_PICK_HEAD", "REVERT_HEAD", "index.lock"]) {
    if (await fs.stat(path.join(gitDir, name)).then(() => true, () => false)) { operation = name; break; }
  }
  return { root, branch, head, branches, operation };
}
export async function switchBranch(context: GitContext, ref: string): Promise<void> {
  const fresh = await gitContext(context.root);
  if (fresh.operation) throw new Error(`Finish the current Git operation first (${fresh.operation}).`);
  const branch = fresh.branches.find(b => b.ref === ref);
  if (!branch) throw new Error("That branch no longer exists. Refresh the branch list.");
  if (ref === `refs/heads/${fresh.branch}`) return;
  if (branch.ref.startsWith("refs/heads/")) {
    await git(context.root, ["switch", "--no-guess", "--no-overwrite-ignore", branch.name]);
    return;
  }
  const tracking = fresh.branches.filter(b => b.ref.startsWith("refs/heads/") && b.upstream === ref);
  if (tracking.length > 1) throw new Error("Several local branches track this remote. Select the local branch you want.");
  if (tracking.length) await git(context.root, ["switch", "--no-guess", "--no-overwrite-ignore", tracking[0].name]);
  else {
    if (fresh.branches.some(b => b.ref.startsWith("refs/heads/") && b.name === branch.name))
      throw new Error(`Local branch '${branch.name}' already exists and tracks a different reference. Select it explicitly or choose another branch.`);
    await git(context.root, ["switch", "--no-overwrite-ignore", "--track", "-c", branch.name, ref]);
  }
}
export async function baselineCommit(context: GitContext, target?: string): Promise<string | null> {
  if (context.operation) throw new Error(`Finish the current Git operation first (${context.operation}).`);
  if (!target) return context.head;
  if (!context.head) throw new Error("Commit the current branch before comparing branches.");
  if (!context.branches.some(b => b.ref === target)) throw new Error("The comparison branch no longer exists.");
  const bases = (await git(context.root, ["merge-base", "--all", context.head, target]).catch(() => { throw new Error("These branches have no shared ancestor, or the required history is unavailable."); })).trim().split("\n").filter(Boolean);
  if (bases.length !== 1) throw new Error("These branches do not have a unique shared ancestor.");
  return bases[0];
}

// Read blobs directly. The user's checkout and index never become a historical version.
export async function exportCommit(root: string, sha: string, signal: AbortSignal): Promise<string> {
  if (signal.aborted) throw new Error("Comparison cancelled.");
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "unknot-baseline-")));
  try {
    const listing = (await git(root, ["ls-tree", "-rz", "--full-tree", sha])).split("\0").filter(Boolean);
    const entries = listing.map(line => {
      const tab = line.indexOf("\t");
      const [mode, type, oid] = line.slice(0, tab).split(" ");
      return { mode, type, oid, name: line.slice(tab + 1) };
    });
    if (entries.some(e => e.type !== "blob")) throw new Error("This baseline contains submodules. Their historical content must be available before comparison.");
    const child = spawn("git", ["-C", root, "cat-file", "--batch"], { windowsHide: true });
    let stderr = "";
    child.stderr.on("data", data => { stderr = (stderr + data).slice(-4000); });
    const exited = new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", code => code === 0 ? resolve() : reject(new Error(stderr || "Could not read baseline objects.")));
    });
    void exited.catch(() => undefined);
    const abort = () => child.kill();
    signal.addEventListener("abort", abort, { once: true });
    const writer = (async () => {
      for (const entry of entries) {
        if (signal.aborted) throw new Error("Comparison cancelled.");
        if (!child.stdin.write(entry.oid + "\n")) await new Promise<void>((resolve, reject) => {
          child.stdin.once("drain", resolve); child.stdin.once("error", reject);
        });
      }
      child.stdin.end();
    })();
    child.stdin.on("error", () => undefined);
    void writer.catch(() => child.kill());
    let buffer = Buffer.alloc(0); let cursor = 0; let size: number | null = null;
    const symlinks: { file: string; target: string }[] = [];
    try {
      for await (const chunk of child.stdout) {
        if (signal.aborted) throw new Error("Comparison cancelled.");
        buffer = Buffer.concat([buffer, chunk]);
        while (cursor < entries.length) {
          if (size === null) {
            const newline = buffer.indexOf(10);
            if (newline < 0) break;
            const header = buffer.subarray(0, newline).toString().split(" ");
            if (header[1] !== "blob" || !/^\d+$/.test(header[2])) throw new Error("Invalid Git object response.");
            size = Number(header[2]); buffer = buffer.subarray(newline + 1);
          }
          if (buffer.length < size + 1) break;
          const entry = entries[cursor++];
          const file = path.resolve(directory, entry.name);
          if (!file.startsWith(directory + path.sep)) throw new Error("Invalid baseline file path.");
          const content = buffer.subarray(0, size);
          await fs.mkdir(path.dirname(file), { recursive: true });
          if (entry.mode === "120000") symlinks.push({ file, target: content.toString() });
          else await fs.writeFile(file, content, { mode: entry.mode === "100755" ? 0o755 : 0o644 });
          buffer = buffer.subarray(size + 1); size = null;
        }
      }
      await writer; await exited;
      if (cursor !== entries.length) throw new Error("Baseline export was incomplete.");
      for (const link of symlinks) {
        if (!path.resolve(path.dirname(link.file), link.target).startsWith(directory + path.sep))
          throw new Error("Baseline references a file outside its repository.");
        await fs.symlink(link.target, link.file);
      }
    } finally { signal.removeEventListener("abort", abort); child.kill(); }
    return directory;
  } catch (error) { await fs.rm(directory, { recursive: true, force: true }); throw error; }
}
