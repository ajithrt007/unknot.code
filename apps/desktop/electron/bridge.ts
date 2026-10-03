// RoslynBridge helper resolution + spawning.
// TypeScript port of `packages/roslyn-sys/src/bridge.rs`.
//
// Resolution order:
//   1. `CODEGRAPH_ROSLYN_BRIDGE` env var (when it points at an existing file;
//      a stale value is recorded and the search continues).
//   2. `<resource-dir>/roslyn-bridge/RoslynBridge[.exe]` — the staged
//      resource directory supplied by Electron.
//   3. Dev-tree publish dir:
//      `packages/roslyn-bridge/bin/Release/net10.0/<rid>/publish/`.

import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export function currentRid(): string {
  const platform = os.platform();
  const arch = os.arch();
  if (platform === "darwin") return arch === "arm64" ? "osx-arm64" : "osx-x64";
  if (platform === "win32") return arch === "arm64" ? "win-arm64" : "win-x64";
  if (platform === "linux") return arch === "arm64" ? "linux-arm64" : "linux-x64";
  throw new Error(`unsupported platform: ${platform}/${arch}`);
}

export function exeName(): string {
  return `RoslynBridge${os.platform() === "win32" ? ".exe" : ""}`;
}

/** Repo root relative to this file in dev (`apps/desktop/electron` -> root). */
function devRepoRoot(): string {
  // dist-electron/main.js in prod has no repo; electron/main.ts in dev does.
  // Walk up from here: electron/ -> desktop/ -> apps/ -> root.
  return path.resolve(__dirname, "..", "..", "..");
}

function devBundlePath(): string {
  return path.join(
    devRepoRoot(),
    "packages",
    "roslyn-bridge",
    "bin",
    "Release",
    "net10.0",
    currentRid(),
    "publish",
    exeName(),
  );
}

export interface HelperResolution {
  helper: string;
  searched: string[];
  notes: string[];
}

function resourceCandidates(resourceDirs: string[]): string[] {
  return [...new Set(resourceDirs.map((dir) => path.resolve(dir)))].map((dir) =>
    path.join(dir, "roslyn-bridge", exeName()),
  );
}

export function locateHelper(resourceDirs: string[] = []): HelperResolution {
  const notes: string[] = [];
  const searched: string[] = [];

  const envOverride = process.env.CODEGRAPH_ROSLYN_BRIDGE;
  if (envOverride) {
    try {
      if (fs.statSync(envOverride).isFile()) {
        ensureExecutable(envOverride);
        return { helper: envOverride, searched, notes };
      }
    } catch {
      // fall through
    }
    notes.push(
      `CODEGRAPH_ROSLYN_BRIDGE=${envOverride} is not a file; continuing search`,
    );
  }

  for (const candidate of resourceCandidates(resourceDirs)) {
    if (isFile(candidate)) {
      ensureExecutable(candidate);
      return { helper: candidate, searched, notes };
    }
    searched.push(candidate);
  }

  const dev = devBundlePath();
  if (isFile(dev)) {
    ensureExecutable(dev);
    return { helper: dev, searched, notes };
  }
  searched.push(dev);

  const report = [
    `no RoslynBridge bundle for ${currentRid()}`,
    ...notes.map((n) => `  note: ${n}`),
    "; searched:",
    ...searched.map((s) => `  - ${s}`),
    "Build one with ./scripts/build-roslyn-bridge.sh <rid> (needs the .NET SDK once),",
    "or point CODEGRAPH_ROSLYN_BRIDGE at a prebuilt RoslynBridge executable.",
  ].join("\n");
  throw new Error(report);
}

function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function ensureExecutable(p: string): void {
  if (os.platform() === "win32") return;
  try {
    const st = fs.statSync(p);
    if ((st.mode & 0o111) === 0) {
      fs.chmodSync(p, st.mode | 0o755);
    }
  } catch {
    // best effort
  }
}

/** Spawn the helper for one .csproj without blocking Electron's main thread. */
export function analyzeToJson(helper: string, csproj: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      helper,
      [csproj],
      {
        encoding: "utf8",
        maxBuffer: 256 * 1024 * 1024,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (error) {
          const status = typeof error.code === "number" ? error.code : "?";
          reject(
            new Error(
              `RoslynBridge exited with ${status}:\n${stdout}\n${stderr || error.message}`,
            ),
          );
          return;
        }
        const json = stdout.trim();
        if (!json) {
          reject(new Error("RoslynBridge returned no output"));
          return;
        }
        resolve(json);
      },
    );
  });
}
