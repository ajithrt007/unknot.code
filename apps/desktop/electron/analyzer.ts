// C# analyzer orchestration: discovers projects, runs RoslynBridge
// per project, and merges the resulting graphs.

import { analyzeToJson, locateHelper } from "./bridge";
import { discoverProjects } from "./solutionLoader";
import { dtoToGraph, mergeInto, type LoadProgress, type MethodGraph } from "./types";

export type ProgressFn = (p: LoadProgress) => void;

export async function analyzePath(
  inputPath: string,
  progress: ProgressFn,
  resourceDirs: string[] = [],
): Promise<MethodGraph> {
  const target = inputPath;
  const emit = (stage: string, detail: string, current: number, total: number) =>
    progress({ target, stage, detail, current, total });

  emit("discover", `Looking for .sln or .csproj in ${inputPath}`, 0, 0);
  const projects = await discoverProjects(inputPath);
  const total = projects.length;
  const names = projects
    .map((p) => p.project_path.split(/[\\/]/).pop() ?? p.project_path)
    .join(", ");
  emit("discover", `Found ${total} project(s): ${names}`, 0, total);

  const { helper } = locateHelper(resourceDirs);
  emit(
    "init",
    `Analyzer ready: ${helper} (self-contained, no SDK needed)`,
    0,
    total,
  );

  const merged: MethodGraph = { methods: {}, edges: [] };
  for (const [index, project] of projects.entries()) {
    const name =
      project.project_path.split(/[\\/]/).pop() ?? project.project_path;
    emit(
      "analyze",
      `Analyzing ${index + 1}/${total}: ${name} — running RoslynBridge…`,
      index,
      total,
    );
    let json: string;
    try {
      json = await analyzeToJson(helper, project.project_path);
    } catch (e) {
      throw new Error(
        `Roslyn bridge failed for project ${project.project_path}: ${(e as Error).message}`,
      );
    }
    const graph = dtoToGraph(json);
    emit(
      "analyze",
      `Parsed ${index + 1}/${total}: ${name} — ${Object.keys(graph.methods).length} methods, ${graph.edges.length} calls`,
      index + 1,
      total,
    );
    mergeInto(merged, graph);
  }

  emit(
    "done",
    `Done — ${Object.keys(merged.methods).length} methods, ${merged.edges.length} calls across ${total} project(s)`,
    total,
    total,
  );
  return merged;
}
