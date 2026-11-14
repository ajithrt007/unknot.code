import { test, expect } from "./fixtures";
import { before } from "./projects";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
const exec = promisify(execFile);

test("first launch has no recents and keeps Projects and Settings available", async ({ desktop }) => {
  await expect(desktop.page.getByText("Projects you open will appear here.")).toBeVisible();
  await expect(desktop.page.getByRole("button", { name: "Open project", exact: true })).toBeDisabled();
  await desktop.page.getByRole("button", { name: "Settings", exact: true }).click();
  await expect(desktop.page.getByRole("heading", { name: "Settings", exact: true })).toBeVisible();
  await desktop.page.getByRole("button", { name: "Projects", exact: true }).click();
  await expect(desktop.page.getByRole("heading", { name: "Open a project" })).toBeVisible();
});

for (const input of ["project", "folder", "solution"] as const) {
  test("opens a " + input + " with a space and Unicode in its path", async ({ desktop, projects }) => {
    const fixture = await projects.project("Fixture", before, "Orders café 日本");
    let openPath = input === "folder" ? fixture.directory : fixture.project;
    if (input === "solution") {
      await exec("dotnet", ["new", "sln", "--format", "sln", "-n", "Orders"], { cwd: fixture.directory });
      openPath = path.join(fixture.directory, "Orders.sln");
      await exec("dotnet", ["sln", openPath, "add", fixture.project]);
    }
    await desktop.open(openPath);
    await desktop.select("Root(");
    await expect(desktop.page.locator(".method-editor .view-lines")).toContainText("Caller");
  });
}

test("opening reports progress, disables duplicate submissions and copies the loading log", async ({ desktop, projects }) => {
  const fixture = await projects.project();
  await desktop.page.locator(".project-add input").fill(fixture.project);
  await desktop.page.getByRole("button", { name: "Open project", exact: true }).click();
  const log = desktop.page.getByRole("status", { name: "Project loading log" });
  await expect(log).toBeVisible();
  await expect(desktop.page.locator(".project-add input")).toBeDisabled();
  const timestamp = await log.locator(".load-terminal__time").first().textContent();
  await desktop.page.getByRole("button", { name: "Copy log", exact: true }).click();
  await expect.poll(() => desktop.app.evaluate(({ clipboard }) => clipboard.readText())).toContain(timestamp!);
  await expect(desktop.page.locator(".project-workspace")).toBeVisible({ timeout: 90_000 });
});

test("Browse cancellation keeps the form, and choosing a project opens it", async ({ desktop, projects }) => {
  const fixture = await projects.project();
  await desktop.page.getByRole("button", { name: "Browse…" }).click();
  await expect(desktop.page.locator(".project-add input")).toHaveValue("");
  await desktop.app.evaluate((_electron, file) => { (globalThis as any).e2e.picker = file; }, fixture.project);
  await desktop.page.getByRole("button", { name: "Browse…" }).click();
  await expect(desktop.page.locator(".project-workspace")).toBeVisible({ timeout: 90_000 });
  await desktop.select("Root(");
});

for (const failure of ["missing path", "non-project folder", "broken project"]) {
  test("recovers after opening a " + failure, async ({ desktop, projects }) => {
    const fixture = await projects.project();
    let invalid = path.join(projects.root, "does-not-exist.csproj");
    if (failure === "non-project folder") { invalid = path.join(projects.root, "empty"); await fs.mkdir(invalid); }
    if (failure === "broken project") { invalid = path.join(projects.root, "Broken.csproj"); await fs.writeFile(invalid, "<Project>"); }
    await desktop.page.locator(".project-add input").fill(invalid);
    await desktop.page.getByRole("button", { name: "Open project", exact: true }).click();
    await expect(desktop.page.getByText("Loading failed", { exact: true })).toBeVisible({ timeout: 90_000 });
    await desktop.page.getByRole("button", { name: "Dismiss", exact: true }).click();
    await expect(desktop.page.getByRole("status", { name: "Project loading log" })).toHaveCount(0);
    await desktop.open(fixture);
  });
}

test("recents survive restart and an indexed project can be reopened", async ({ desktop, projects }) => {
  const fixture = await projects.project();
  await desktop.open(fixture);
  await desktop.select("Existing(");
  await desktop.restart();
  const recent = desktop.page.locator(".project-card__open");
  await expect(recent).toContainText(fixture.name);
  await recent.click();
  await expect(desktop.page.locator(".project-workspace")).toBeVisible({ timeout: 90_000 });
  await desktop.select("Existing(");
});

test("opening an already open project does not duplicate its tab", async ({ desktop, projects }) => {
  const fixture = await projects.project();
  await desktop.open(fixture);
  await desktop.open(fixture);
  await expect(desktop.page.getByRole("button", { name: "Close Fixture", exact: true })).toHaveCount(1);
});

test("closing the active project chooses a valid tab and removing a recent preserves source", async ({ desktop, projects }) => {
  const first = await projects.project("One");
  const second = await projects.project("Two");
  await desktop.open(first);
  await desktop.open(second);
  await desktop.page.getByRole("button", { name: "Close Two", exact: true }).click();
  await expect(desktop.page.getByRole("button", { name: "Projects", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(desktop.page.getByRole("button", { name: "One", exact: true })).toBeVisible();
  await desktop.page.getByRole("button", { name: "Projects", exact: true }).click();
  await desktop.page.getByRole("button", { name: "Delete Two", exact: true }).click();
  await expect(desktop.page.getByRole("button", { name: "Confirm delete Two" })).toBeVisible();
  await desktop.page.getByRole("button", { name: "Confirm delete Two" }).click();
  await expect(desktop.page.locator(".project-card__open").filter({ hasText: second.project })).toHaveCount(0);
  expect(await fs.readFile(second.source, "utf8")).toBe(before);
});

test("project tabs retain independent method selection and view", async ({ desktop, projects }) => {
  const first = await projects.project("One");
  const second = await projects.project("Two");
  await desktop.open(first); await desktop.select("Existing("); await desktop.view("execution");
  await desktop.open(second); await desktop.select("Root(");
  await desktop.page.locator(".editor-tab__label").getByText("One", { exact: true }).click();
  await expect(desktop.page.getByRole("combobox", { name: "View", exact: true })).toHaveValue("execution");
  await expect(desktop.page.locator(".editor-heading")).toContainText("Existing");
  await desktop.page.locator(".editor-tab__label").getByText("Two", { exact: true }).click();
  await expect(desktop.page.getByRole("combobox", { name: "View", exact: true })).toHaveValue("default");
  await expect(desktop.page.locator(".editor-heading")).toContainText("Root");
});

test("closing and reopening a project restores Default view", async ({ desktop, projects }) => {
  const fixture = await projects.repo();
  await desktop.open(fixture); await desktop.view("diff-uncommitted"); await desktop.diff();
  await desktop.page.getByRole("button", { name: "Close Fixture", exact: true }).click();
  await desktop.open(fixture);
  await expect(desktop.page.getByRole("combobox", { name: "View", exact: true })).toHaveValue("default");
});
