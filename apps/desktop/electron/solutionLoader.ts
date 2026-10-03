// .NET solution/project discovery.
// Parses `.sln` / `.csproj` as plain text — never spawns `dotnet`.

import { promises as fs } from "node:fs";
import * as path from "node:path";

export interface ProjectDescriptor {
  project_path: string;
  target_framework: string | null;
}

/** Resolve a user path (.sln, .csproj, or directory) to .csproj projects. */
export async function discoverProjects(input: string): Promise<ProjectDescriptor[]> {
  let stat;
  let canonical: string;
  try {
    [stat, canonical] = await Promise.all([fs.stat(input), fs.realpath(input)]);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") throw new Error(`path does not exist: ${input}`);
    throw error;
  }

  if (stat.isDirectory()) {
    let sln: string | null = null;
    let csproj: string | null = null;
    for (const entry of await fs.readdir(canonical)) {
      const full = path.join(canonical, entry);
      const ext = path.extname(entry).toLowerCase();
      if (ext === ".sln") sln = full;
      else if (ext === ".csproj") csproj = full;
    }
    if (sln) return discoverFromSln(sln);
    if (csproj) return [await describeProject(csproj)];
    throw new Error(`no .sln or .csproj found in directory ${canonical}`);
  }

  const ext = path.extname(canonical).toLowerCase();
  if (ext === ".sln") return discoverFromSln(canonical);
  if (ext === ".csproj") return [await describeProject(canonical)];
  throw new Error(
    `unsupported input \`${ext || "<no extension>"}\` (expected .sln, .csproj, or a directory)`,
  );
}

async function discoverFromSln(sln: string): Promise<ProjectDescriptor[]> {
  // Project lines look like:
  //   Project("{GUID}") = "App", "src\App.csproj", "{GUID}"
  // Filter on `.csproj` so solution folders / C++ projects are skipped.
  let text: string;
  try {
    text = await fs.readFile(sln, "utf8");
  } catch (e) {
    throw new Error(`failed to read solution ${sln}: ${(e as Error).message}`);
  }
  const slnDir = path.dirname(sln);
  const projectPaths: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const rel = slnProjectPath(raw);
    if (!rel) continue;
    // Solution files use Windows separators even on Unix.
    const normalized = rel.replace(/\\/g, "/");
    const full = path.isAbsolute(normalized)
      ? normalized
      : path.join(slnDir, normalized);
    projectPaths.push(full);
  }
  if (projectPaths.length === 0) {
    throw new Error(`no .csproj projects found in solution ${sln}`);
  }
  return Promise.all(projectPaths.map(describeProject));
}

function slnProjectPath(line: string): string | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("Project(")) return null;
  const eq = trimmed.indexOf("=");
  if (eq === -1) return null;
  const rhs = trimmed.slice(eq + 1);
  const segments: string[] = [];
  let rest = rhs;
  for (;;) {
    const start = rest.indexOf('"');
    if (start === -1) break;
    const after = rest.slice(start + 1);
    const end = after.indexOf('"');
    if (end === -1) break;
    segments.push(after.slice(0, end).trim());
    rest = after.slice(end + 1);
  }
  return (
    segments.find(
      (s) => s.length > ".csproj".length && s.toLowerCase().endsWith(".csproj"),
    ) ?? null
  );
}

async function describeProject(csproj: string): Promise<ProjectDescriptor> {
  return {
    project_path: csproj,
    target_framework: await readTargetFramework(csproj),
  };
}

async function readTargetFramework(csproj: string): Promise<string | null> {
  let text: string;
  try {
    text = await fs.readFile(csproj, "utf8");
  } catch {
    return null;
  }
  const value =
    tagValue(text, "TargetFramework") ?? tagValue(text, "TargetFrameworks");
  if (!value) return null;
  const first = value.split(";")[0].trim();
  return first || null;
}

function tagValue(text: string, tag: string): string | null {
  const open = `<${tag}>`;
  const close = `</${tag}>`;
  const start = text.indexOf(open);
  if (start === -1) return null;
  const rest = text.slice(start + open.length);
  const end = rest.indexOf(close);
  if (end === -1) return null;
  const value = rest.slice(0, end).trim();
  return value || null;
}
