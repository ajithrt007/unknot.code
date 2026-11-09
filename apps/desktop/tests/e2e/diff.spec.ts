import { test, expect } from "./fixtures";
import { before, after, navigationCode } from "./projects";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { GRAPH_COLORS } from "../../src/graph/colors";

test("uncommitted overview includes all changes and complete historical caller chains", async ({ desktop, projects }) => {
  const fixture = await projects.repo();
  await desktop.open(fixture); await desktop.view("diff-uncommitted");
  const result = await desktop.diff();
  expect(result.counts).toEqual({ added: 1, modified: 2, removed: 1 });
  expect(result.affected_ids).toHaveLength(1);
  expect(result.graph.methods[result.affected_ids[0]].name).toBe("Root");
  await expect(desktop.page.getByTestId("method-node")).toHaveCount(5);
  expect(Object.values(result.edge_changes).sort()).toEqual(["added", "removed"]);
});

test("staged and unstaged differences cancelling each other produce an empty comparison", async ({ desktop, projects }) => {
  const fixture = await projects.repo();
  await projects.git(fixture.directory, "add", "Code.cs");
  await fs.writeFile(fixture.source, before);
  await desktop.open(fixture); await desktop.view("diff-uncommitted");
  expect((await desktop.diff()).counts).toEqual({ added: 0, modified: 0, removed: 0 });
  await expect(desktop.page.getByText("No changed methods", { exact: true })).toBeVisible();
  expect(await projects.git(fixture.directory, "diff", "--cached", "--name-only")).toBe("Code.cs");
});

test("nonignored untracked source participates and ignored source does not", async ({ desktop, projects }) => {
  const fixture = await projects.repo(before);
  await fs.writeFile(path.join(fixture.directory, "Untracked.cs"), "public class Extra { public int Untracked() => 7; }");
  await fs.mkdir(path.join(fixture.directory, "ignored"));
  await fs.writeFile(path.join(fixture.directory, "ignored/Ignored.cs"), "public class Ignored { public int IgnoreMe() => 8; }");
  await desktop.open(fixture); await desktop.view("diff-uncommitted");
  const result = await desktop.diff();
  expect(result.counts).toEqual({ added: 1, modified: 0, removed: 0 });
  await expect(desktop.page.getByTestId("method-node")).toContainText("Untracked");
  await expect(desktop.page.getByTestId("method-node").filter({ hasText: "IgnoreMe" })).toHaveCount(0);
});

for (const change of [
  { name: "method body", code: before.replace("=> 1", "=> 77"), modified: 1 },
  { name: "comment inside declaration", code: before.replace("=> 1", "=> /* explanation */ 1"), modified: 1 },
  { name: "formatting inside declaration", code: before.replace("Existing() => 1", "Existing()  => 1"), modified: 1 },
  { name: "line endings", code: before.replace(/\n/g, "\r\n"), modified: 0 },
  { name: "line-number shifts", code: "\n\n" + before, modified: 0 },
  { name: "comments outside declarations", code: "// project note\n" + before, modified: 0 },
]) {
  test("uncommitted comparison classifies " + change.name, async ({ desktop, projects }) => {
    const fixture = await projects.repo(change.code);
    await desktop.open(fixture); await desktop.view("diff-uncommitted");
    expect((await desktop.diff()).counts).toEqual({ added: 0, modified: change.modified, removed: 0 });
    if (!change.modified) await expect(desktop.page.getByText("No changed methods", { exact: true })).toBeVisible();
    else await expect(desktop.page.locator(".method-node--modified")).toContainText("Existing");
  });
}

test("signature changes are a removal and addition with their caller marked modified", async ({ desktop, projects }) => {
  const fixture = await projects.repo(before.replace("Existing() =>", "Existing(int value = 0) =>"));
  await desktop.open(fixture); await desktop.view("diff-uncommitted");
  const result = await desktop.diff();
  expect(result.counts).toEqual({ added: 1, modified: 1, removed: 1 });
  await expect(desktop.page.locator(".method-node--added")).toContainText("Existing");
  await expect(desktop.page.locator(".method-node--removed")).toContainText("Existing");
  await expect(desktop.page.locator(".method-node--modified")).toContainText("Caller");
});

test("moving declarations changes their location without guessing renamed symbols", async ({ desktop, projects }) => {
  const fixture = await projects.repo(before);
  await fs.rename(fixture.source, path.join(fixture.directory, "Moved.cs"));
  await desktop.open(fixture); await desktop.view("diff-uncommitted");
  expect((await desktop.diff()).counts).toEqual({ added: 0, modified: 4, removed: 0 });
  await desktop.clickNode("Existing", "modified");
  await expect(desktop.page.locator(".method-diff-meta")).toContainText("Declaration unchanged");
});

test("deep caller traversal has no depth limit and cycles deduplicate", async ({ desktop, projects }) => {
  const chain = "public class Fixture {\n" + Array.from({ length: 24 }, (_, i) =>
    "public int Chain" + i + "() => " + (i === 23 ? "1" : "Chain" + (i + 1) + "()") + ";").join("\n") +
    "\npublic int CycleA() => CycleB();\npublic int CycleB() => CycleA() + Chain0();\n}";
  const fixture = await projects.repo(chain);
  await projects.git(fixture.directory, "add", "."); await projects.git(fixture.directory, "commit", "-m", "Caller chain");
  await fs.writeFile(fixture.source, chain.replace("Chain23() => 1", "Chain23() => 2"));
  await desktop.open(fixture); await desktop.view("diff-uncommitted");
  const result = await desktop.diff();
  expect(result.counts).toEqual({ added: 0, modified: 1, removed: 0 });
  expect(new Set(result.affected_ids).size).toBe(25);
  await expect(desktop.page.getByTestId("method-node")).toHaveCount(26);
});

test("implementations and dispatch callers participate in impact traversal", async ({ desktop, projects }) => {
  const fixture = await projects.repo(navigationCode);
  await projects.git(fixture.directory, "add", "."); await projects.git(fixture.directory, "commit", "-m", "Dispatch fixture");
  await fs.writeFile(fixture.source, navigationCode.replace("value + 1", "value + 2"));
  await desktop.open(fixture); await desktop.view("diff-uncommitted");
  const result = await desktop.diff();
  const names = result.affected_ids.map((id: string) => result.graph.methods[id].name);
  expect(names).toEqual(expect.arrayContaining(["Work", "Dispatch", "Caller", "Root"]));
  expect(result.graph.edges.some((edge: any) => edge.kind === "implements")).toBeTruthy();
});

test("diff impact colours, selection and relationship colours remain independent", async ({ desktop, projects }) => {
  await desktop.open(await projects.repo()); await desktop.view("diff-uncommitted"); await desktop.diff();
  const colours = await desktop.page.evaluate(palette => {
    const probe = document.createElement("span"); document.body.append(probe);
    const result: Record<string, string> = {};
    for (const [key, value] of Object.entries(palette)) { probe.style.color = value; result[key] = getComputedStyle(probe).color; }
    probe.remove(); return result;
  }, { added: GRAPH_COLORS.added, modified: GRAPH_COLORS.modified, removed: GRAPH_COLORS.removed,
    changed: GRAPH_COLORS.changed, affected: GRAPH_COLORS.affectedCaller, focus: GRAPH_COLORS.focus, edge: GRAPH_COLORS.edge.normal });
  for (const kind of ["added", "modified", "removed"]) {
    const cards = desktop.page.locator(".method-node--" + kind);
    for (const card of await cards.all()) {
      await expect(card).toHaveCSS("border-color", colours.changed);
      await expect(card.locator(".method-diff-badge")).toHaveCSS("color", colours[kind]);
    }
  }
  await expect(desktop.page.locator(".method-node--affected")).toHaveCSS("border-color", colours.affected);
  const strokes = await desktop.page.locator(".react-flow__edge-path").evaluateAll(nodes => nodes.map(n => getComputedStyle(n).stroke));
  expect(strokes.length).toBeGreaterThan(0);
  expect(strokes.every(c => c === colours.edge)).toBeTruthy();
  await desktop.clickNode("Existing", "modified");
  await expect(desktop.page.locator(".method-node--selected")).toHaveCSS("border-color", colours.changed);
  await expect.poll(() => desktop.page.locator(".method-node--selected").evaluate(e => getComputedStyle(e).boxShadow)).toContain(colours.focus);
});

for (const kind of ["added", "modified", "removed"] as const) {
  test(kind + " methods open a read-only baseline/saved code comparison", async ({ desktop, projects }) => {
    const fixture = await projects.repo();
    await desktop.open(fixture); await desktop.view("diff-uncommitted"); const result = await desktop.diff();
    const name = kind === "added" ? "Added" : kind === "removed" ? "Removed" : "Existing";
    await desktop.clickNode(name, kind);
    const editor = desktop.page.locator(".method-editor--diff");
    await expect(editor).toContainText("Baseline " + result.baseline_sha.slice(0, 8));
    await expect(editor.locator(".view-lines:visible").first()).toBeVisible();
    if (kind === "modified") await expect.poll(async () => (await editor.locator(".view-lines").allTextContents()).join(" ")).toMatch(/=>\s*3/);
    const text = (await editor.locator(".view-lines").allTextContents()).join(" ");
    expect(text).toContain(name);
    if (kind === "modified") { expect(text).toMatch(/=>\s*1/); expect(text).toMatch(/=>\s*3/); }
    if (kind === "added") expect((await editor.locator(".original .view-lines").allTextContents()).join("").trim()).toBe("");
    await editor.locator(".editor.modified").click({ position: { x: 120, y: 40 } });
    await desktop.page.keyboard.type("DO_NOT_WRITE");
    expect(await fs.readFile(fixture.source, "utf8")).toBe(after);
    await expect(editor).not.toContainText("DO_NOT_WRITE");
    await expect(desktop.page.getByTestId("method-node")).toHaveCount(5);
    if (kind === "removed") {
      expect(await desktop.page.locator(".method-node--selected").getAttribute("data-method-id")).toMatch(/^baseline:/);
      await expect(desktop.page.getByRole("button", { name: "Reload source", exact: true })).toHaveCount(0);
      await desktop.view("default");
      await expect(desktop.page.locator(".method-editor--diff")).toHaveCount(0);
      await expect(desktop.page.getByRole("navigation", { name: "Node traversal" })).not.toContainText("Removed");
      await expect(desktop.page.locator(".method-node--removed")).toHaveCount(0);
    }
  });
}

test("affected callers retain normal source and selecting them preserves the diff overview", async ({ desktop, projects }) => {
  await desktop.open(await projects.repo()); await desktop.view("diff-uncommitted"); await desktop.diff();
  await desktop.clickNode("Root", "affected");
  await expect(desktop.page.locator(".method-editor:not(.method-editor--diff) .view-lines")).toContainText("Root");
  await expect(desktop.page.getByTestId("method-node")).toHaveCount(5);
});

test("code comparison adapts between wide side-by-side and narrow inline layouts", async ({ desktop, projects }) => {
  await desktop.open(await projects.repo()); await desktop.view("diff-uncommitted"); await desktop.diff();
  await desktop.clickNode("Existing", "modified"); await desktop.size(1600, 900);
  const divider = desktop.page.getByRole("separator", { name: "Resize code editor", exact: true });
  const handle = (await divider.boundingBox())!;
  await desktop.page.mouse.move(handle.x + 3, handle.y + 100); await desktop.page.mouse.down();
  await desktop.page.mouse.move(handle.x - 320, handle.y + 100, { steps: 20 }); await desktop.page.mouse.up();
  await expect.poll(() => desktop.page.locator("#editor-panel").evaluate(e => e.clientWidth)).toBeGreaterThan(700);
  await expect.poll(() => desktop.page.locator(".method-editor--diff .editor.original").evaluate(e => e.getBoundingClientRect().width)).toBeGreaterThan(100);
  await expect.poll(() => desktop.page.locator(".method-editor--diff .editor.modified").evaluate(e => e.getBoundingClientRect().width)).toBeGreaterThan(100);
  await desktop.size(800, 600);
  await expect.poll(() => desktop.page.locator(".method-editor--diff .editor.original").evaluate(e => e.getBoundingClientRect().width)).toBeLessThan(100);
  expect(await desktop.page.locator(".method-editor--diff").evaluate(e => e.getBoundingClientRect().right <= innerWidth)).toBeTruthy();
});

test("branch mode requests a target and focuses its search field without switching branches", async ({ desktop, projects }) => {
  const fixture = await projects.repo();
  await desktop.open(fixture); await desktop.view("diff-branch");
  await expect(desktop.page.getByText("Choose a branch to compare against", { exact: true })).toBeVisible();
  await expect(desktop.page.getByRole("textbox", { name: "Search compare against", exact: true })).toBeFocused();
  await desktop.target("refs/heads/main");
  expect((await desktop.diff()).counts).toEqual({ added: 1, modified: 2, removed: 1 });
  expect(await projects.git(fixture.directory, "branch", "--show-current")).toBe("feature");
});

test("branch comparison uses the shared ancestor and includes saved feature edits", async ({ desktop, projects }) => {
  const fixture = await projects.repo(before);
  const base = await projects.git(fixture.directory, "rev-parse", "HEAD");
  await projects.git(fixture.directory, "switch", "main");
  await fs.writeFile(path.join(fixture.directory, "MainOnly.cs"), "public class MainOnly { public int OnlyOnMain() => 9; }");
  await projects.git(fixture.directory, "add", "."); await projects.git(fixture.directory, "commit", "-m", "Main advances");
  await projects.git(fixture.directory, "switch", "feature");
  await fs.writeFile(fixture.source, before.replace("=> 1", "=> 5"));
  await projects.git(fixture.directory, "add", "."); await projects.git(fixture.directory, "commit", "-m", "Feature changes");
  await fs.writeFile(fixture.source, before.replace("=> 1", "=> 6"));
  await desktop.open(fixture); await desktop.target("refs/heads/main"); await desktop.view("diff-branch");
  const result = await desktop.diff();
  expect(result.baseline_sha).toBe(base);
  expect(result.counts).toEqual({ added: 0, modified: 1, removed: 0 });
  await expect(desktop.page.getByTestId("method-node").filter({ hasText: "OnlyOnMain" })).toHaveCount(0);
  await desktop.clickNode("Existing", "modified");
  await expect.poll(async () => (await desktop.page.locator(".method-editor--diff .view-lines").allTextContents()).join(" ")).toMatch(/=>\s*6/);
});

for (const invalid of ["unrelated", "ambiguous", "deleted"] as const) {
  test("branch comparison reports " + invalid + " history without choosing another baseline", async ({ desktop, projects }) => {
    const fixture = await projects.repo(before);
    const tree = await projects.git(fixture.directory, "rev-parse", "HEAD^{tree}");
    let target = "refs/heads/main";
    if (invalid === "unrelated") {
      const sha = await projects.git(fixture.directory, "commit-tree", tree, "-m", "Unrelated");
      target = "refs/heads/unrelated"; await projects.git(fixture.directory, "update-ref", target, sha);
    } else if (invalid === "ambiguous") {
      const base = await projects.git(fixture.directory, "rev-parse", "HEAD");
      const a = await projects.git(fixture.directory, "commit-tree", tree, "-p", base, "-m", "A");
      const b = await projects.git(fixture.directory, "commit-tree", tree, "-p", base, "-m", "B");
      const first = await projects.git(fixture.directory, "commit-tree", tree, "-p", a, "-p", b, "-m", "First merge");
      const second = await projects.git(fixture.directory, "commit-tree", tree, "-p", b, "-p", a, "-m", "Second merge");
      await projects.git(fixture.directory, "update-ref", "refs/heads/feature", first);
      target = "refs/heads/ambiguous"; await projects.git(fixture.directory, "update-ref", target, second);
    }
    await desktop.open(fixture); await desktop.target(target);
    if (invalid === "deleted") await projects.git(fixture.directory, "branch", "-D", "main");
    await desktop.view("diff-branch");
    await expect(desktop.page.locator(".diff-legend")).toHaveText("Something went wrong.", { timeout: 90_000 });
    const error = (await desktop.events("diff-status")).at(-1);
    expect(error.status).toBe("error"); expect(error.error.length).toBeGreaterThan(0);
    expect(error.result).toBeUndefined();
    await expect(desktop.page.locator(".diff-legend")).not.toContainText(/ at |\.ts:|unknot-baseline/);
  });
}

test("comparison target persists across tabs and restart while the branch follows Git", async ({ desktop, projects }) => {
  const fixture = await projects.repo();
  await projects.remote(fixture.directory);
  await desktop.open(fixture); await desktop.target("refs/remotes/origin/main"); await desktop.view("diff-branch"); await desktop.diff();
  const second = await projects.project("Other");
  await desktop.open(second);
  await desktop.page.locator(".editor-tab__label").getByText("Fixture", { exact: true }).click();
  await expect(desktop.page.getByRole("combobox", { name: "View", exact: true })).toHaveValue("diff-branch");
  await desktop.restart();
  await projects.git(fixture.directory, "switch", "main");
  await desktop.open(fixture);
  await expect(desktop.page.locator(".branch-button")).toContainText("main");
  await desktop.branches();
  await expect(desktop.page.getByRole("combobox", { name: "Compare against", exact: true })).toHaveValue("refs/remotes/origin/main");
});

test("saved edits reuse the baseline and update the selected code without moving its node", async ({ desktop, projects }) => {
  const fixture = await projects.repo();
  await desktop.open(fixture); await desktop.view("diff-uncommitted"); const previous = await desktop.diff();
  const cache = await desktop.app.evaluate(() => [...(globalThis as any).e2e.services.graph.gitDiff.sessions.values()].map((s: any) => s.cache.id));
  await desktop.clickNode("Existing", "modified"); await desktop.graphReady();
  const beforeBox = (await desktop.page.locator(".method-node--selected").boundingBox())!;
  const mark = await desktop.mark();
  await fs.writeFile(fixture.source, after.replace("=> 3", "=> 333"));
  await desktop.indexedSince(mark);
  await expect.poll(async () => (await desktop.events("diff-status")).at(-1)?.result?.comparison_id, { timeout: 90_000 }).not.toBe(previous.comparison_id);
  const current = await desktop.diff();
  expect(current.revision).not.toBe(previous.revision);
  expect(await desktop.app.evaluate(() => [...(globalThis as any).e2e.services.graph.gitDiff.sessions.values()].map((s: any) => s.cache.id))).toEqual(cache);
  await expect.poll(async () => (await desktop.page.locator(".method-editor--diff .view-lines").allTextContents()).join(" ")).toContain("333");
  await desktop.graphReady();
  const afterBox = (await desktop.page.locator(".method-node--selected").boundingBox())!;
  expect(Math.hypot(beforeBox.x - afterBox.x, beforeBox.y - afterBox.y)).toBeLessThan(2);
});

test("external target movement recomputes the merge base", async ({ desktop, projects }) => {
  const fixture = await projects.repo();
  await projects.git(fixture.directory, "add", "."); await projects.git(fixture.directory, "commit", "-m", "Feature commit");
  await desktop.open(fixture); await desktop.target("refs/heads/main"); await desktop.view("diff-branch"); await desktop.diff();
  const head = await projects.git(fixture.directory, "rev-parse", "HEAD");
  await projects.git(fixture.directory, "update-ref", "refs/heads/main", head);
  await expect.poll(async () => (await desktop.events("diff-status")).at(-1)?.result?.baseline_sha, { timeout: 30_000 }).toBe(head);
  expect((await desktop.diff()).counts).toEqual({ added: 0, modified: 0, removed: 0 });
});

test("leaving diff during analysis cancels publication and closing releases its baseline cache", async ({ desktop, projects }) => {
  await desktop.open(await projects.repo());
  await desktop.view("diff-uncommitted");
  await expect(desktop.page.locator(".diff-legend")).toBeVisible();
  await desktop.view("default");
  await desktop.app.evaluate(async () => { for (const s of (globalThis as any).e2e.services.graph.gitDiff.sessions.values()) await s.work; });
  expect((await desktop.events("diff-status")).at(-1).status).toBe("idle");
  await expect(desktop.page.locator(".diff-legend")).toHaveCount(0);
  await desktop.view("diff-uncommitted"); await desktop.diff();
  await desktop.page.getByRole("button", { name: "Close Fixture", exact: true }).click();
  await expect.poll(() => desktop.app.evaluate(() => (globalThis as any).e2e.services.graph.gitDiff.sessions.size)).toBe(0);
});

test("dependency warnings remain in Default and are hidden in both diff modes", async ({ desktop, projects }) => {
  const fixture = await projects.repo();
  const assets = path.join(fixture.directory, "obj", "project.assets.json");
  const data = JSON.parse(await fs.readFile(assets, "utf8"));
  data.logs = [{ code: "NU1903", level: "Warning", message: "Fixture dependency audit warning", targetGraphs: ["net10.0"] }];
  await fs.writeFile(assets, JSON.stringify(data));
  await desktop.open(fixture);
  await expect(desktop.page.locator(".dependency-warnings")).toBeVisible();
  await desktop.view("diff-uncommitted"); await desktop.diff();
  await expect(desktop.page.locator(".dependency-warnings")).toHaveCount(0);
  await desktop.target("refs/heads/main"); await desktop.view("diff-branch"); await desktop.diff();
  await expect(desktop.page.locator(".dependency-warnings")).toHaveCount(0);
  await desktop.view("default");
  await expect(desktop.page.locator(".dependency-warnings")).toBeVisible();
});
