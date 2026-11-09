import { test as base, expect, _electron, type ElectronApplication, type Page, type TestInfo } from "@playwright/test";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { Projects, type Project } from "./projects";

const require = createRequire(import.meta.url);
export const desktopPath = fileURLToPath(new URL("../..", import.meta.url));
const launcher = fileURLToPath(new URL("./launcher.cjs", import.meta.url));
type LaunchOptions = { updates?: "installed" | "disabled" | "portable"; realAI?: boolean };
export class Desktop {
  app!: ElectronApplication;
  page!: Page;
  readonly errors: string[] = [];
  readonly logs: string[] = [];
  private options: LaunchOptions = {};
  private running = false;
  constructor(readonly profile: string, readonly info: TestInfo) {}
  async launch(options: LaunchOptions = this.options) {
    this.options = options;
    await fs.mkdir(this.profile, { recursive: true });
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) if (value !== undefined && !key.startsWith("GIT_")) env[key] = value;
    env.GIT_CONFIG_NOSYSTEM = "1";
    env.GIT_CONFIG_GLOBAL = path.join(this.profile, "empty-git-config");
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.CODEGRAPH_CSHARP_ANALYZER;
    delete env.CODEGRAPH_ROSLYN_BRIDGE;
    delete env.UNKNOT_CODE_UPDATE_TOKEN;
    env.UNKNOT_E2E_DESKTOP = desktopPath;
    env.UNKNOT_E2E_PROFILE = this.profile;
    env.UNKNOT_E2E_UPDATES = options.updates ?? "disabled";
    env.UNKNOT_E2E_HEADED = !process.env.CI && process.env.UNKNOT_E2E_HEADED === "1" ? "1" : "0";
    if (options.realAI) env.UNKNOT_E2E_REAL_AI = "1"; else delete env.UNKNOT_E2E_REAL_AI;
    this.app = await _electron.launch({ executablePath: require("electron"), args: [launcher],
      cwd: desktopPath, env, timeout: 30_000 });
    this.running = true;
    this.app.process().stdout?.on("data", data => { this.logs.push(String(data)); if (process.env.UNKNOT_E2E_LOG) process.stdout.write(data); });
    this.app.process().stderr?.on("data", data => this.logs.push(String(data)));
    this.page = await this.app.firstWindow();
    this.page.setDefaultTimeout(15_000);
    this.page.on("pageerror", error => this.errors.push(error.stack ?? String(error)));
    this.page.on("console", message => { if (message.type() === "error") this.errors.push(message.text()); });
    this.page.on("crash", () => this.errors.push("Renderer crashed"));
    await this.app.context().tracing.start({ screenshots: true, snapshots: true, sources: true });
    await expect(this.page.getByRole("heading", { name: "Open a project", exact: true })).toBeVisible();
    expect(await this.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible())).toBe(env.UNKNOT_E2E_HEADED === "1");
  }
  async close() {
    if (!this.running) return;
    this.running = false;
    const failed = this.info.status !== this.info.expectedStatus || this.errors.length > 0;
    if (failed) {
      await this.page.screenshot({ path: this.info.outputPath("failure.png") }).catch(() => undefined);
      await this.info.attach("visible-ui", { body: await this.page.locator("body").innerText().catch(() => ""), contentType: "text/plain" });
    }
    const trace = this.info.outputPath("trace-" + this.logs.length + ".zip");
    await this.app.context().tracing.stop(failed ? { path: trace } : {}).catch(() => undefined);
    if (failed) await this.info.attach("trace", { path: trace, contentType: "application/zip" }).catch(() => undefined);
    const child = this.app.process();
    await this.app.close();
    await expect.poll(() => child.exitCode !== null || child.signalCode !== null).toBeTruthy();
  }
  async restart(options = this.options) { await this.close(); await this.launch(options); }
  async open(input: string | Project) {
    await this.page.getByRole("button", { name: "Projects", exact: true }).click();
    await this.page.locator(".project-add input").fill(typeof input === "string" ? input : input.project);
    await this.page.getByRole("button", { name: "Open project", exact: true }).click();
    await expect(this.page.locator(".project-workspace, .load-terminal:has-text('Loading failed')")).toBeVisible({ timeout: 90_000 });
    if (await this.page.getByText("Loading failed", { exact: true }).count()) {
      throw new Error(await this.page.getByRole("status", { name: "Project loading log" }).innerText());
    }
    await expect(this.page.locator(".refresh-indicator")).toHaveCount(0, { timeout: 90_000 });
    await expect(this.page.getByRole("button", { name: "Expand all classes", includeHidden: true })).toBeEnabled();
    if (process.env.UNKNOT_E2E_LOG) await this.app.evaluate(() => {
      for (const watcher of (globalThis as any).e2e.services.graph.watchers.values()) {
        watcher.on("all", (event: string, file: string) => console.log("E2E_WATCH", event, file));
      }
    });
  }
  async select(name: string) {
    await this.editor(true);
    await this.page.getByRole("button", { name: "Expand all classes", exact: true }).click();
    const method = this.page.locator(".class-tree__method").filter({ hasText: name });
    await expect(method).toHaveCount(1);
    await method.click();
    await expect(this.page.locator(".editor-heading")).toContainText(name.split("(")[0]);
    await expect(this.page.locator(".method-editor:not(.method-editor--diff) .monaco-editor, .method-editor--diff .monaco-diff-editor").first()).toBeVisible({ timeout: 30_000 });
  }
  async editor(open: boolean) {
    const toggle = this.page.getByRole("button", { name: "Toggle code editor", exact: true });
    if ((await toggle.getAttribute("aria-pressed") === "true") !== open) await toggle.click();
    await expect(this.page.locator("#editor-panel")).toBeVisible({ visible: open });
  }
  async view(mode: string) { await this.page.getByRole("combobox", { name: "View", exact: true }).selectOption(mode); }
  async branches() {
    if (!await this.page.getByRole("dialog", { name: "Branches", exact: true }).count()) await this.page.locator(".branch-button").click();
    await expect(this.page.getByRole("combobox", { name: "Current branch", exact: true })).toBeEnabled({ timeout: 90_000 });
  }
  async target(ref: string) {
    await this.branches();
    await this.page.getByRole("combobox", { name: "Compare against", exact: true }).selectOption(ref);
    await this.page.getByRole("button", { name: "Close branches" }).click();
  }
  async checkout(ref: string) {
    await this.branches();
    await this.page.getByRole("combobox", { name: "Current branch", exact: true }).selectOption(ref);
  }
  async events(name?: string): Promise<any[]> {
    return this.app.evaluate((_electron, name) => (globalThis as any).e2e.events
      .filter((e: any) => !name || e.name === name).map((e: any) => e.value), name);
  }
  async mark() { return (await this.events()).length; }
  async indexedSince(mark: number, project?: string) {
    await expect.poll(async () => (await this.app.evaluate((_electron, mark) => (globalThis as any).e2e.events.slice(mark), mark))
      .some((e: any) => e.name === "project-index-status" && !!e.value.revision && (!project || e.value.project_id === project)),
    { timeout: 90_000, message: "a new successful index must be published" }).toBeTruthy();
    await expect(this.page.locator(".refresh-indicator")).toHaveCount(0, { timeout: 90_000 });
  }
  async diff(): Promise<any> {
    await expect(this.page.locator(".diff-legend")).toContainText(/added|Something went wrong/, { timeout: 90_000 });
    const events = await this.events("diff-status");
    const last = events.at(-1);
    expect(last?.status, JSON.stringify(last)).toBe("ready");
    return last.result;
  }
  async graphReady() {
    await this.page.locator(".react-flow:visible .react-flow__viewport").evaluate(async viewport => {
      await new Promise<void>((resolve, reject) => {
        const start = performance.now(); let changed = start; let previous = "";
        const frame = () => {
          const nodes = [...viewport.querySelectorAll(".react-flow__node")];
          const current = viewport.getAttribute("style") + JSON.stringify(nodes.map(n => {
            const r = n.getBoundingClientRect(); return [r.x, r.y, r.width, r.height];
          }));
          const now = performance.now();
          if (current !== previous) { previous = current; changed = now; }
          if (nodes.length && now - changed > 350) return resolve();
          if (now - start > 15_000) return reject(new Error("Graph geometry did not settle"));
          requestAnimationFrame(frame);
        };
        frame();
      });
    });
  }
  async clickNode(name: string, kind?: string) {
    await this.editor(false);
    await this.graphReady();
    await this.page.locator(".react-flow:visible .react-flow__controls-fitview").click();
    await this.graphReady();
    const node = this.page.getByTestId("method-node").filter({ hasText: name });
    const match = kind ? node.locator("xpath=self::*[contains(@class, 'method-node--" + kind + "')]") : node;
    await expect(match).toHaveCount(1);
    await match.click();
    await this.editor(true);
    await expect(this.page.locator(".editor-heading")).toContainText(name);
    await expect(this.page.locator(".method-editor:not(.method-editor--diff) .monaco-editor, .method-editor--diff .monaco-diff-editor").first()).toBeVisible({ timeout: 30_000 });
    await expect.poll(async () => (await this.page.locator(".method-editor .view-lines").allTextContents()).join(" "),
      { timeout: 30_000 }).toContain(name.split("(")[0]);
  }
  async size(width: number, height: number) {
    await this.app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setContentSize(...size as [number, number]), [width, height]);
    await expect.poll(() => this.page.evaluate(() => innerWidth)).toBe(width);
  }
}
export const test = base.extend<{ desktop: Desktop; projects: Projects }>({
  projects: async ({}, use) => {
    const projects = await Projects.create();
    try { await use(projects); } finally { await projects.dispose(); }
  },
  desktop: async ({ projects }, use, info) => {
    const desktop = new Desktop(path.join(projects.root, "profile"), info);
    try {
      await desktop.launch();
      await use(desktop);
    } finally {
      try { await desktop.close(); }
      finally {
        const log = info.outputPath("electron.log");
        await fs.writeFile(log, desktop.logs.join(""));
        await info.attach("electron.log", { path: log, contentType: "text/plain" });
        expect(desktop.errors, "Unexpected renderer exceptions or console errors").toEqual([]);
      }
    }
  },
});
export { expect };
