import { test, expect } from "./fixtures";
import { before, after } from "./projects";
import { promises as fs } from "node:fs";
import * as path from "node:path";

test("non-Git projects hide branch controls and both diff options", async ({ desktop, projects }) => {
  await desktop.open(await projects.project());
  await expect(desktop.page.locator(".branch-controls")).toHaveCount(0);
  expect(await desktop.page.getByRole("combobox", { name: "View", exact: true }).locator("option").allTextContents())
    .toEqual(["Default", "Code execution flow view"]);
});

test("branch button precedes View and selectors group complete local and remote references", async ({ desktop, projects }) => {
  const fixture = await projects.repo();
  await projects.remote(fixture.directory);
  await projects.remote(fixture.directory, "upstream");
  await projects.git(fixture.directory, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  await desktop.open(fixture);
  const button = desktop.page.locator(".branch-button");
  await expect(button).toContainText("feature");
  await expect(button).toHaveAttribute("title", "feature\n" + fixture.directory);
  expect(await desktop.page.locator(".branch-controls").evaluate(e => e.nextElementSibling?.classList.contains("view-picker"))).toBeTruthy();
  await desktop.branches();
  const selector = desktop.page.getByRole("combobox", { name: "Compare against", exact: true });
  expect(await selector.locator("optgroup").evaluateAll(nodes => nodes.map(n => n.getAttribute("label")))).toEqual(["Local", "origin", "upstream"]);
  await expect(selector.locator('option[value="refs/heads/main"]')).toHaveCount(1);
  await expect(selector.locator('option[value="refs/remotes/origin/main"]')).toHaveCount(1);
  await expect(selector).not.toContainText("origin/HEAD");
  await desktop.page.getByRole("textbox", { name: "Search compare against", exact: true }).fill("upstream");
  await expect(selector.locator("optgroup")).toHaveCount(1);
  await desktop.page.keyboard.press("Escape");
  await expect(button).toBeFocused();
});

test("branch selectors refresh on opening and support filtering without changing checkout", async ({ desktop, projects }) => {
  const fixture = await projects.repo();
  await desktop.open(fixture);
  await projects.git(fixture.directory, "branch", "created-after-open");
  await desktop.target("refs/heads/created-after-open");
  expect(await projects.git(fixture.directory, "branch", "--show-current")).toBe("feature");
  await desktop.branches();
  await expect(desktop.page.getByRole("combobox", { name: "Compare against", exact: true })).toHaveValue("refs/heads/created-after-open");
  await desktop.page.getByRole("textbox", { name: "Search current branch", exact: true }).fill("nothing");
  await expect(desktop.page.getByText("No matching branches")).toBeVisible();
  await expect(desktop.page.getByRole("combobox", { name: "Current branch", exact: true })).toHaveValue("refs/heads/feature");
});

test("detached HEAD shows its short commit and a local selection attaches HEAD", async ({ desktop, projects }) => {
  const fixture = await projects.repo(before);
  const sha = await projects.git(fixture.directory, "rev-parse", "HEAD");
  await projects.git(fixture.directory, "switch", "--detach");
  await desktop.open(fixture);
  await expect(desktop.page.locator(".branch-button")).toContainText("Detached · " + sha.slice(0, 8));
  await desktop.checkout("refs/heads/main");
  await expect(desktop.page.locator(".branch-button")).toContainText("main");
});

test("unborn HEAD keeps its branch and exposes Uncommitted view", async ({ desktop, projects }) => {
  const fixture = await projects.project();
  await projects.git(fixture.directory, "init", "-b", "new-project");
  await desktop.open(fixture);
  await expect(desktop.page.locator(".branch-button")).toContainText("new-project");
  await desktop.view("diff-uncommitted");
  const result = await desktop.diff();
  expect(result.counts).toEqual({ added: 4, modified: 0, removed: 0 });
});

test("selecting the current branch does not reindex or alter files", async ({ desktop, projects }) => {
  const fixture = await projects.repo();
  await desktop.open(fixture);
  const indexes = await desktop.events("project-index-status");
  await desktop.checkout("refs/heads/feature");
  expect(await desktop.events("project-index-status")).toEqual(indexes);
  expect(await fs.readFile(fixture.source, "utf8")).toBe(after);
});

test("local switching carries compatible staged and unstaged changes without stashing", async ({ desktop, projects }) => {
  const fixture = await projects.repo();
  await projects.git(fixture.directory, "branch", "copy");
  await projects.git(fixture.directory, "add", "Code.cs");
  await fs.writeFile(fixture.source, after + "// saved unstaged comment\n");
  await desktop.open(fixture);
  const mark = await desktop.mark();
  await desktop.checkout("refs/heads/copy");
  await expect(desktop.page.locator(".branch-button")).toContainText("copy");
  await desktop.indexedSince(mark);
  expect(await fs.readFile(fixture.source, "utf8")).toBe(after + "// saved unstaged comment\n");
  expect(await projects.git(fixture.directory, "diff", "--cached", "--name-only")).toBe("Code.cs");
  expect(await projects.git(fixture.directory, "diff", "--name-only")).toBe("Code.cs");
  expect(await projects.git(fixture.directory, "stash", "list")).toBe("");
});

test("checkout refuses overwriting saved changes and can recover with another branch", async ({ desktop, projects }) => {
  const fixture = await projects.repo(before);
  await projects.git(fixture.directory, "switch", "main");
  await fs.writeFile(fixture.source, before.replace("=> 1", "=> 99"));
  await projects.git(fixture.directory, "add", "Code.cs"); await projects.git(fixture.directory, "commit", "-m", "Conflicting target");
  await projects.git(fixture.directory, "switch", "feature");
  await projects.git(fixture.directory, "branch", "safe-copy");
  await fs.writeFile(fixture.source, after);
  await desktop.open(fixture);
  await desktop.checkout("refs/heads/main");
  await expect(desktop.page.getByRole("dialog", { name: "Branches" }).getByRole("alert")).toContainText(/overwritten|local changes/i);
  await expect(desktop.page.locator(".branch-button")).toContainText("feature");
  expect(await fs.readFile(fixture.source, "utf8")).toBe(after);
  expect(await projects.git(fixture.directory, "stash", "list")).toBe("");
  await desktop.checkout("refs/heads/safe-copy");
  await expect(desktop.page.locator(".branch-button")).toContainText("safe-copy");
});

for (const existing of [false, true]) {
  test("remote checkout " + (existing ? "reuses its existing tracking branch" : "creates a local tracking branch"), async ({ desktop, projects }) => {
    const fixture = await projects.repo(before);
    await projects.remote(fixture.directory, "origin", "remote-work");
    if (existing) await projects.git(fixture.directory, "branch", "--track", "tracked", "origin/remote-work");
    await desktop.open(fixture);
    await desktop.checkout("refs/remotes/origin/remote-work");
    const expected = existing ? "tracked" : "remote-work";
    await expect(desktop.page.locator(".branch-button")).toContainText(expected);
    expect(await projects.git(fixture.directory, "branch", "--show-current")).toBe(expected);
    expect(await projects.git(fixture.directory, "rev-parse", "--symbolic-full-name", "@{upstream}")).toBe("refs/remotes/origin/remote-work");
  });
}

test("remote checkout refuses an unrelated local name instead of resetting it", async ({ desktop, projects }) => {
  const fixture = await projects.repo(before);
  await projects.remote(fixture.directory, "origin", "conflict");
  await projects.git(fixture.directory, "branch", "conflict");
  const original = await projects.git(fixture.directory, "rev-parse", "conflict");
  await desktop.open(fixture);
  await desktop.checkout("refs/remotes/origin/conflict");
  await expect(desktop.page.getByRole("dialog", { name: "Branches" }).getByRole("alert")).toContainText(/already|tracking|conflict/i);
  expect(await projects.git(fixture.directory, "branch", "--show-current")).toBe("feature");
  expect(await projects.git(fixture.directory, "rev-parse", "conflict")).toBe(original);
});

test("checkout respects another worktree holding a branch", async ({ desktop, projects }) => {
  const fixture = await projects.repo(before);
  await projects.git(fixture.directory, "worktree", "add", path.join(projects.root, "other-worktree"), "main");
  await desktop.open(fixture);
  await desktop.checkout("refs/heads/main");
  await expect(desktop.page.getByRole("dialog", { name: "Branches" }).getByRole("alert")).toContainText(/worktree|already.*(used|checked)/i);
  expect(await projects.git(fixture.directory, "branch", "--show-current")).toBe("feature");
});

test("repository operation conflicts show a useful checkout error", async ({ desktop, projects }) => {
  const fixture = await projects.repo(before);
  await fs.writeFile(path.join(fixture.directory, ".git", "MERGE_HEAD"), await projects.git(fixture.directory, "rev-parse", "main"));
  await desktop.open(fixture);
  await desktop.checkout("refs/heads/main");
  await expect(desktop.page.getByRole("dialog", { name: "Branches" }).getByRole("alert")).toContainText(/merge|operation|progress|finish/i);
  expect(await projects.git(fixture.directory, "branch", "--show-current")).toBe("feature");
});

for (const unavailable of ["missing", "broken"]) {
  test("successful checkout retains the new branch when its project is " + unavailable, async ({ desktop, projects }) => {
    const fixture = await projects.repo(before);
    await projects.git(fixture.directory, "switch", "-c", "unavailable");
    if (unavailable === "missing") await projects.git(fixture.directory, "rm", "Fixture.csproj");
    else { await fs.writeFile(fixture.project, "<Project>"); await projects.git(fixture.directory, "add", "Fixture.csproj"); }
    await projects.git(fixture.directory, "commit", "-m", "Project unavailable");
    await projects.git(fixture.directory, "switch", "feature");
    await desktop.open(fixture);
    await desktop.checkout("refs/heads/unavailable");
    await expect(desktop.page.locator(".branch-button")).toContainText("unavailable");
    await expect.poll(async () => (await desktop.events("repository-status")).some(e => !!e.unavailable), { timeout: 90_000 }).toBeTruthy();
    await expect(desktop.page.locator(".repository-overlay")).toBeVisible();
    expect(await projects.git(fixture.directory, "branch", "--show-current")).toBe("unavailable");
    await expect(desktop.page.getByRole("button", { name: "Close Fixture", exact: true })).toBeVisible();
    await desktop.checkout("refs/heads/feature");
    await expect(desktop.page.locator(".branch-button")).toContainText("feature");
    await expect(desktop.page.locator(".repository-overlay")).toHaveCount(0, { timeout: 90_000 });
    await desktop.page.getByRole("button", { name: "Close branches" }).click();
    await desktop.select("Root(");
  });
}

test("projects sharing a checkout both reindex after switching", async ({ desktop, projects }) => {
  const fixture = await projects.repo(before);
  const second = await projects.project("Two", "public class Two { public int Other() => 2; }", "Fixture/second");
  await projects.git(fixture.directory, "add", "."); await projects.git(fixture.directory, "commit", "-m", "Second project");
  await projects.git(fixture.directory, "branch", "-f", "main", "HEAD");
  await desktop.open(fixture); await desktop.open(second);
  const mark = await desktop.mark();
  await desktop.checkout("refs/heads/main");
  await expect(desktop.page.locator(".branch-button")).toContainText("main");
  await expect.poll(async () => {
    const events = (await desktop.events()).slice(mark);
    return new Set(events.filter(e => !!e.revision).map(e => e.project_id)).size;
  }, { timeout: 90_000 }).toBe(2);
  await desktop.page.getByRole("button", { name: "Close branches" }).click();
  await desktop.page.locator(".editor-tab__label").getByText("Fixture", { exact: true }).click();
  await expect(desktop.page.locator(".branch-button")).toContainText("main");
  await expect(desktop.page.locator(".repository-overlay")).toHaveCount(0);
  await desktop.select("Root(");
});

test("external checkout refreshes the branch label and reindexes on window focus", async ({ desktop, projects }) => {
  const fixture = await projects.repo(before);
  await desktop.open(fixture); await desktop.select("Existing(");
  const mark = await desktop.mark();
  await projects.git(fixture.directory, "switch", "main");
  await desktop.app.evaluate(({ BrowserWindow }) => { const window = BrowserWindow.getAllWindows()[0]; window.blur(); window.focus(); });
  await expect(desktop.page.locator(".branch-button")).toContainText("main", { timeout: 30_000 });
  await desktop.indexedSince(mark);
  await expect(desktop.page.locator(".repository-overlay")).toHaveCount(0);
});

test("branch popover fits narrow windows and long branch labels retain a tooltip", async ({ desktop, projects }) => {
  const fixture = await projects.repo(before);
  const branch = "features/a-very-long-branch-name-for-orders-and-customer-information";
  await projects.git(fixture.directory, "switch", "-c", branch);
  await desktop.open(fixture); await desktop.size(800, 600); await desktop.branches();
  expect(await desktop.page.getByRole("dialog", { name: "Branches" }).evaluate(e => {
    const r = e.getBoundingClientRect(); return r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight;
  })).toBeTruthy();
  await expect(desktop.page.locator(".branch-button")).toHaveAttribute("title", branch + "\n" + fixture.directory);
  await desktop.page.getByRole("button", { name: "Close branches" }).click();
  await expect(desktop.page.locator(".branch-button")).toBeFocused();
});
