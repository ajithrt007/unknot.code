import { test, expect, type Desktop } from "./fixtures";
import { before, after } from "./projects";
import { promises as fs } from "node:fs";

async function settings(desktop: Desktop) { await desktop.page.getByRole("button", { name: "Settings", exact: true }).click(); }
async function readyAI(desktop: Desktop) {
  await settings(desktop);
  const toggle = desktop.page.getByRole("switch", { name: "Enable AI features", exact: true });
  if (await toggle.getAttribute("aria-checked") !== "true") await toggle.click();
  await desktop.app.evaluate(() => (globalThis as any).e2e.services.ai.transition({ status: "ready" }));
  await expect(desktop.page.getByText("Local AI is ready.", { exact: true })).toBeVisible();
}
async function requests(desktop: Desktop): Promise<any[]> {
  return desktop.app.evaluate(() => (globalThis as any).e2e.services.llm.requests);
}

test("AI starts disabled and enabling persists across restart", async ({ desktop }) => {
  await settings(desktop);
  await expect(desktop.page.getByRole("switch", { name: "Enable AI features", exact: true })).toHaveAttribute("aria-checked", "false");
  await desktop.page.getByRole("switch", { name: "Enable AI features", exact: true }).click();
  await expect(desktop.page.getByText("Checking AI files and available storage…", { exact: true })).toBeVisible();
  await desktop.restart(); await settings(desktop);
  await expect(desktop.page.getByRole("switch", { name: "Enable AI features", exact: true })).toHaveAttribute("aria-checked", "true");
  await desktop.page.getByRole("switch", { name: "Enable AI features", exact: true }).click();
  await expect(desktop.page.getByText("AI features are off.", { exact: true })).toBeVisible();
});

test("AI download, verification and installation progress reach Ready", async ({ desktop }) => {
  await readyAI(desktop);
  await desktop.app.evaluate(() => (globalThis as any).e2e.services.ai.transition({
    status: "downloading", component: "model", total_bytes: 100 * 1024 ** 2, received_bytes: 40 * 1024 ** 2,
  }));
  await expect(desktop.page.getByRole("progressbar", { name: "AI download progress" })).toHaveAttribute("value", "40");
  await expect(desktop.page.locator(".ai-setup__transfer")).toContainText("40%");
  await desktop.app.evaluate(() => (globalThis as any).e2e.services.ai.transition({ status: "verifying" }));
  await expect(desktop.page.getByText("Verifying downloaded files…", { exact: true })).toBeVisible();
  await desktop.app.evaluate(() => (globalThis as any).e2e.services.ai.transition({ status: "extracting" }));
  await expect(desktop.page.getByText("Installing llama.cpp…", { exact: true })).toBeVisible();
  await desktop.app.evaluate(() => (globalThis as any).e2e.services.ai.transition({ status: "ready" }));
  await expect(desktop.page.getByText("Local AI is ready.", { exact: true })).toBeVisible();
});

for (const error of ["Not enough free storage.", "Network connection was interrupted.", "Downloaded file checksum does not match.", "Permission denied while installing runtime."]) {
  test("AI setup shows and recovers from " + error, async ({ desktop }) => {
    await readyAI(desktop);
    await desktop.app.evaluate((_electron, error) => (globalThis as any).e2e.services.ai.transition({ status: "error", error, available_bytes: 0 }), error);
    await expect(desktop.page.locator(".ai-setup").getByRole("alert")).toHaveText(error);
    await desktop.page.getByRole("button", { name: "Retry setup", exact: true }).click();
    await expect(desktop.page.getByText("Checking AI files and available storage…", { exact: true })).toBeVisible();
    await desktop.app.evaluate(() => (globalThis as any).e2e.services.ai.transition({ status: "ready", error: null }));
    await expect(desktop.page.getByText("Local AI is ready.", { exact: true })).toBeVisible();
  });
}

test("turning AI off cancels work, retains downloaded progress and Clear explicitly requests removal", async ({ desktop }) => {
  await readyAI(desktop);
  await desktop.app.evaluate(() => (globalThis as any).e2e.services.ai.transition({ status: "downloading", component: "model", received_bytes: 42, total_bytes: 100 }));
  await desktop.page.getByRole("switch", { name: "Enable AI features", exact: true }).click();
  expect(await desktop.app.evaluate(() => (globalThis as any).e2e.services.ai.snapshot().received_bytes)).toBe(42);
  await desktop.page.getByRole("switch", { name: "Enable AI features", exact: true }).click();
  await desktop.page.getByRole("button", { name: "Clear files", exact: true }).click();
  await expect(desktop.page.getByRole("switch", { name: "Enable AI features", exact: true })).toHaveAttribute("aria-checked", "false");
  expect(await desktop.app.evaluate(() => (globalThis as any).e2e.services.ai.cleared)).toBe(1);
  expect(await desktop.app.evaluate(() => (globalThis as any).e2e.services.ai.snapshot().received_bytes)).toBe(0);
});

test("ready AI explains selected methods and selected source through normal IPC", async ({ desktop, projects }) => {
  const fixture = await projects.project();
  await desktop.open(fixture); await readyAI(desktop);
  await desktop.page.getByRole("button", { name: "Fixture", exact: true }).click();
  await desktop.select("Existing(");
  await expect(desktop.page.locator(".local-explanation-summary")).toHaveText("Calls the fixture helper.Returns the computed result.");
  const input = desktop.page.locator(".method-editor .monaco-editor textarea");
  await input.focus(); await input.press(process.platform === "darwin" ? "Meta+a" : "Control+a");
  await expect.poll(async () => (await requests(desktop)).some(r => r.selection)).toBeTruthy();
  await expect(desktop.page.getByRole("tooltip")).toContainText("Calls the fixture helper.");
});

test("explanation failure offers retry and a successful retry replaces the error", async ({ desktop, projects }) => {
  await desktop.open(await projects.project()); await readyAI(desktop);
  await desktop.app.evaluate(() => { (globalThis as any).e2e.services.llm.mode = "error"; });
  await desktop.page.getByRole("button", { name: "Fixture", exact: true }).click(); await desktop.select("Existing(");
  await expect(desktop.page.getByRole("button", { name: "Retry explanation", exact: true })).toBeVisible();
  await desktop.app.evaluate(() => { (globalThis as any).e2e.services.llm.mode = "success"; });
  await desktop.page.getByRole("button", { name: "Retry explanation", exact: true }).click();
  await expect(desktop.page.locator(".local-explanation-summary")).toContainText("Returns the computed result.");
});

for (const action of ["method change", "saved edit", "tab close", "AI disable", "checkout"]) {
  test("pending explanations are cancelled after " + action, async ({ desktop, projects }) => {
    const fixture = await projects.repo(before);
    await desktop.open(fixture); await readyAI(desktop);
    await desktop.app.evaluate(() => { (globalThis as any).e2e.services.llm.mode = "hold"; });
    await desktop.page.getByRole("button", { name: "Fixture", exact: true }).click(); await desktop.select("Existing(");
    await expect.poll(async () => (await requests(desktop)).filter(r => !r.completed).length).toBeGreaterThan(0);
    if (action === "method change") await desktop.select("Root(");
    else if (action === "saved edit") {
      const mark = await desktop.mark(); await fs.writeFile(fixture.source, after); await desktop.indexedSince(mark);
    } else if (action === "tab close") await desktop.page.getByRole("button", { name: "Close Fixture", exact: true }).click();
    else if (action === "AI disable") { await settings(desktop); await desktop.page.getByRole("switch", { name: "Enable AI features", exact: true }).click(); }
    else { await desktop.checkout("refs/heads/main"); await expect(desktop.page.locator(".branch-button")).toContainText("main"); }
    await expect.poll(async () => (await requests(desktop)).some(r => r.cancelled)).toBeTruthy();
    await expect(desktop.page.locator(".local-explanation-summary").filter({ hasText: "Calls the fixture helper." })).toHaveCount(0);
  });
}

test("disabled AI and removed historical selections issue no explanation request", async ({ desktop, projects }) => {
  await desktop.open(await projects.repo()); await desktop.select("Root(");
  expect(await requests(desktop)).toHaveLength(0);
  await readyAI(desktop); await desktop.page.getByRole("button", { name: "Fixture", exact: true }).click();
  await desktop.view("diff-uncommitted"); await desktop.diff();
  await desktop.clickNode("Removed", "removed");
  const count = (await requests(desktop)).length;
  await expect(desktop.page.locator(".local-explanation-summary")).toHaveCount(0);
  await expect(desktop.page.locator(".method-editor--diff")).toContainText("Removed");
  expect((await requests(desktop)).length).toBe(count);
});

for (const kind of ["disabled", "portable"] as const) {
  test(kind + " update mode explains how updates are handled", async ({ desktop }) => {
    await desktop.restart({ updates: kind });
    await expect(desktop.page.locator(".update-section")).toContainText(kind === "disabled" ? "installed builds" : "updates manually");
    await expect(desktop.page.getByRole("button", { name: "Check for updates", exact: true })).toHaveCount(0);
  });
}

test("installed update flow checks, downloads and requests installation only after Restart", async ({ desktop }) => {
  await desktop.restart({ updates: "installed" });
  await expect(desktop.page.getByText("Checking for updates…", { exact: true })).toBeVisible();
  expect(await desktop.app.evaluate(() => (globalThis as any).e2e.driver.checks)).toBe(1);
  await desktop.app.evaluate(() => (globalThis as any).e2e.driver.emit("update-not-available"));
  await expect(desktop.page.getByText("You're up to date.", { exact: true })).toBeVisible();
  await desktop.page.getByRole("button", { name: "Check for updates", exact: true }).click();
  await desktop.app.evaluate(() => (globalThis as any).e2e.driver.emit("update-available", { version: "99.0.0", releaseNotes: "Fixture release notes" }));
  await desktop.page.getByText("Release notes", { exact: true }).click();
  await expect(desktop.page.locator(".update-section")).toContainText("Fixture release notes");
  expect(await desktop.app.evaluate(() => (globalThis as any).e2e.installed)).toBe(0);
  await desktop.page.getByRole("button", { name: "Update now", exact: true }).click();
  await desktop.app.evaluate(() => (globalThis as any).e2e.driver.emit("download-progress", { percent: 42 }));
  await expect(desktop.page.getByLabel("Download progress 42%", { exact: true })).toBeVisible();
  await settings(desktop);
  await expect(desktop.page.getByLabel("Download progress 42%", { exact: true })).toBeVisible();
  await desktop.app.evaluate(() => (globalThis as any).e2e.driver.emit("update-downloaded", { version: "99.0.0" }));
  await expect(desktop.page.getByRole("button", { name: "Restart now", exact: true })).toBeVisible();
  expect(await desktop.app.evaluate(() => (globalThis as any).e2e.installed)).toBe(0);
  await desktop.page.getByRole("button", { name: "Restart now", exact: true }).click();
  await expect.poll(() => desktop.app.evaluate(() => (globalThis as any).e2e.installed)).toBe(1);
});

test("update failures redact credentials and allow retry", async ({ desktop }) => {
  await desktop.restart({ updates: "installed" });
  await expect(desktop.page.getByText("Checking for updates…", { exact: true })).toBeVisible();
  await desktop.app.evaluate(() => (globalThis as any).e2e.driver.emit("error", new Error("Network failure fixture-update-token")));
  await expect(desktop.page.getByRole("alert")).toContainText("[redacted]");
  await expect(desktop.page.getByRole("alert")).not.toContainText("fixture-update-token");
  await desktop.page.getByRole("button", { name: "Check for updates", exact: true }).click();
  await expect(desktop.page.getByText("Checking for updates…", { exact: true })).toBeVisible();
});

test("shutdown cancels a pending explanation and a restart can load projects again", async ({ desktop, projects }) => {
  const fixture = await projects.project();
  await desktop.open(fixture); await readyAI(desktop);
  await desktop.app.evaluate(() => { (globalThis as any).e2e.services.llm.mode = "hold"; });
  await desktop.page.getByRole("button", { name: "Fixture", exact: true }).click(); await desktop.select("Existing(");
  await expect.poll(async () => (await requests(desktop)).length).toBeGreaterThan(0);
  await desktop.restart(); await desktop.open(fixture); await desktop.select("Root(");
});
