import { test, expect } from "./fixtures";
import { before, after } from "./projects";
import { promises as fs } from "node:fs";
import * as path from "node:path";

test("saved external edits refresh the selected method and semantic navigation", async ({ desktop, projects }) => {
  const fixture = await projects.project();
  await desktop.open(fixture); await desktop.select("Existing(");
  const mark = await desktop.mark();
  await fs.writeFile(fixture.source, before.replace("=> 1", "=> 1234"));
  await desktop.indexedSince(mark);
  await expect(desktop.page.locator(".method-editor .view-lines")).toContainText("1234");
  await desktop.select("Root(");
  await expect(desktop.page.locator(".method-editor .view-lines")).toContainText("Caller");
});

test("adding, renaming and deleting a source file updates the explorer", async ({ desktop, projects }) => {
  const fixture = await projects.project();
  await desktop.open(fixture);
  const extra = path.join(fixture.directory, "Extra.cs"), renamed = path.join(fixture.directory, "Renamed.cs");
  let mark = await desktop.mark();
  await fs.writeFile(extra, "public class Extra { public int NewMethod() => 17; }");
  await desktop.indexedSince(mark); await desktop.select("NewMethod(");
  mark = await desktop.mark(); await fs.rename(extra, renamed); await desktop.indexedSince(mark);
  await expect(desktop.page.locator(".method-editor .view-lines")).toContainText("17");
  mark = await desktop.mark(); await fs.rm(renamed); await desktop.indexedSince(mark);
  await desktop.page.getByRole("button", { name: "Expand all classes", exact: true }).click();
  await expect(desktop.page.locator(".class-tree__method").filter({ hasText: "NewMethod(" })).toHaveCount(0);
  await expect(desktop.page.locator(".method-editor .view-lines")).toHaveCount(0);
});

test("signature changes invalidate the old selection and publish the new symbol", async ({ desktop, projects }) => {
  const fixture = await projects.project();
  await desktop.open(fixture); await desktop.select("Existing(");
  const mark = await desktop.mark();
  await fs.writeFile(fixture.source, before.replace("Existing() =>", "Existing(int value = 0) =>"));
  await desktop.indexedSince(mark);
  await expect(desktop.page.locator(".method-node--selected")).toHaveCount(0);
  await desktop.select("Existing(int");
  await expect(desktop.page.locator(".method-editor .view-lines")).toContainText("value = 0");
});

test("rapid saved edits publish the latest source and relationships", async ({ desktop, projects }) => {
  const fixture = await projects.project();
  await desktop.open(fixture); await desktop.select("Existing(");
  const mark = await desktop.mark();
  for (let i = 10; i <= 15; i++) await fs.writeFile(fixture.source, after.replace("=> 3", "=> " + i));
  await desktop.indexedSince(mark);
  await expect(desktop.page.locator(".method-editor .view-lines")).toContainText("15");
  await desktop.select("Caller(");
  await expect(desktop.page.getByTestId("method-node").filter({ hasText: "Added(" })).toHaveCount(1);
  await expect(desktop.page.getByTestId("method-node").filter({ hasText: "Removed(" })).toHaveCount(0);
});

test("indexing errors recover after a project file is repaired", async ({ desktop, projects }) => {
  const fixture = await projects.project();
  await desktop.open(fixture); await desktop.select("Root(");
  const xml = await fs.readFile(fixture.project, "utf8");
  const mark = await desktop.mark();
  await fs.writeFile(fixture.project, "<Project>");
  await expect.poll(async () => (await desktop.events()).slice(mark).some(e => e.status === "error"), { timeout: 90_000 }).toBeTruthy();
  await expect(desktop.page.locator(".workspace-error")).toBeVisible();
  const repair = await desktop.mark();
  await fs.writeFile(fixture.project, xml);
  await desktop.indexedSince(repair);
  await desktop.select("Root(");
  await expect(desktop.page.locator(".workspace-error")).toHaveCount(0);
});

test("closing a project during indexing cancels its watchers and late results", async ({ desktop, projects }) => {
  const fixture = await projects.project();
  await desktop.open(fixture);
  const mark = await desktop.mark();
  await fs.writeFile(fixture.source, after);
  await expect.poll(async () => (await desktop.events()).slice(mark).some(e => e.status === "queued")).toBeTruthy();
  await desktop.page.getByRole("button", { name: "Close Fixture", exact: true }).click();
  await expect.poll(() => desktop.app.evaluate(() => ({
    roots: (globalThis as any).e2e.services.graph.scheduler.roots.size,
    watchers: (globalThis as any).e2e.services.graph.watchers.size,
  }))).toEqual({ roots: 0, watchers: 0 });
  await expect(desktop.page.locator(".project-workspace")).toHaveCount(0);
  await desktop.open(fixture); await desktop.select("Added(");
});

test("shutdown during indexing releases child processes and database locks", async ({ desktop, projects }) => {
  const fixture = await projects.project();
  await desktop.open(fixture);
  const mark = await desktop.mark();
  await fs.writeFile(fixture.source, after);
  await expect.poll(async () => (await desktop.events()).slice(mark).some(e => e.status === "queued")).toBeTruthy();
  await desktop.restart();
  await desktop.open(fixture); await desktop.select("Added(");
  await expect(desktop.page.locator(".method-editor .view-lines")).toContainText("4");
});

test("switching tabs while a saved edit is indexed does not replace the active graph", async ({ desktop, projects }) => {
  const first = await projects.project("One");
  const second = await projects.project("Two", "public class Two { public int OnlyTwo() => 2; }");
  await desktop.open(first); await desktop.select("Existing(");
  await desktop.open(second); await desktop.select("OnlyTwo(");
  const mark = await desktop.mark(); await fs.writeFile(first.source, after); await desktop.indexedSince(mark);
  await expect(desktop.page.locator(".editor-heading")).toContainText("OnlyTwo");
  await expect(desktop.page.getByTestId("method-node")).not.toContainText("Added");
  await desktop.page.getByRole("button", { name: "One", exact: true }).click(); await desktop.select("Added(");
});

test("source changes arriving while a project opens are not lost", async ({ desktop, projects }) => {
  const fixture = await projects.project();
  await desktop.page.locator(".project-add input").fill(fixture.project);
  await desktop.page.getByRole("button", { name: "Open project", exact: true }).click();
  await expect(desktop.page.getByRole("status", { name: "Project loading log" })).toBeVisible();
  await fs.writeFile(fixture.source, after);
  await expect(desktop.page.locator(".project-workspace")).toBeVisible({ timeout: 90_000 });
  await expect(desktop.page.getByRole("button", { name: "Expand all classes", exact: true })).toBeEnabled();
  await desktop.select("Added(");
});
