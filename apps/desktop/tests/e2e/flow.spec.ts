import { test, expect, type Desktop } from "./fixtures";
import { before, navigationCode } from "./projects";
import { promises as fs } from "node:fs";

async function viewport(desktop: Desktop) {
  return desktop.page.locator(".react-flow:visible .react-flow__viewport").evaluate(e => {
    const matrix = new DOMMatrix(getComputedStyle(e).transform); return { x: matrix.e, y: matrix.f, zoom: matrix.a };
  });
}
for (const mode of ["default", "diff-uncommitted", "diff-branch", "execution"]) {
  test("Control mouse navigation, zoom and Fit work in " + mode, async ({ desktop, projects }) => {
    const fixture = await projects.repo(before.replace("=> 1", "=> 3"));
    await desktop.open(fixture); await desktop.select("Caller(");
    if (mode === "diff-branch") await desktop.target("refs/heads/main");
    await desktop.view(mode);
    if (mode.startsWith("diff-")) await desktop.diff();
    if (mode === "execution") await expect(desktop.page.locator(".execution-node").first()).toBeVisible();
    await desktop.editor(false); await desktop.graphReady();
    const canvas = desktop.page.locator(mode === "execution" ? ".execution-canvas" : ".graph-view");
    const box = (await canvas.boundingBox())!;
    const start = { x: box.x + box.width / 2, y: box.y + box.height - 100 };
    await desktop.page.mouse.move(start.x, start.y);
    const original = await viewport(desktop);
    await desktop.page.mouse.move(start.x + 40, start.y - 30, { steps: 20 }); await desktop.graphReady();
    expect(await viewport(desktop)).toEqual(original);
    await desktop.page.keyboard.down("Control");
    await desktop.page.mouse.move(start.x + 120, start.y - 80, { steps: 40 });
    await expect.poll(async () => Math.hypot((await viewport(desktop)).x - original.x, (await viewport(desktop)).y - original.y)).toBeGreaterThan(1);
    await desktop.page.keyboard.up("Control"); await desktop.graphReady();
    const panned = await viewport(desktop);
    expect(panned.zoom).toBe(original.zoom);
    await desktop.page.mouse.move(start.x - 30, start.y + 10, { steps: 20 }); await desktop.graphReady();
    expect(await viewport(desktop)).toEqual(panned);
    await desktop.page.getByRole("button", { name: "zoom in", exact: true }).click(); await desktop.graphReady();
    expect((await viewport(desktop)).zoom).toBeGreaterThan(panned.zoom);
    await desktop.page.getByRole("button", { name: "zoom out", exact: true }).click(); await desktop.graphReady();
    await desktop.page.getByRole("button", { name: "fit view", exact: true }).click(); await desktop.graphReady();
    expect(await viewport(desktop)).not.toEqual(panned);
    if (mode !== "execution") {
      const canvasBox = (await canvas.boundingBox())!;
      for (const node of await desktop.page.locator(".graph-view .react-flow__node").all()) {
        const nodeBox = (await node.boundingBox())!;
        expect(nodeBox.x).toBeGreaterThanOrEqual(canvasBox.x - 1);
        expect(nodeBox.x + nodeBox.width).toBeLessThanOrEqual(canvasBox.x + canvasBox.width + 1);
        expect(nodeBox.y).toBeGreaterThanOrEqual(canvasBox.y - 1);
        expect(nodeBox.y + nodeBox.height).toBeLessThanOrEqual(canvasBox.y + canvasBox.height + 1);
      }
    }
  });
}

test("Control navigation stops after leaving the canvas or losing window focus", async ({ desktop, projects }) => {
  await desktop.open(await projects.project()); await desktop.editor(false); await desktop.graphReady();
  const box = (await desktop.page.locator(".graph-view").boundingBox())!;
  await desktop.page.mouse.move(box.x + 200, box.y + 200); await desktop.page.keyboard.down("Control");
  await desktop.page.mouse.move(box.x + 300, box.y + 250, { steps: 30 });
  await desktop.page.mouse.move(10, 10); await desktop.graphReady();
  const left = await viewport(desktop);
  await desktop.page.mouse.move(30, 15, { steps: 10 }); await desktop.graphReady();
  expect(await viewport(desktop)).toEqual(left);
  await desktop.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].blur());
  await desktop.page.keyboard.up("Control"); await desktop.graphReady();
  expect(await viewport(desktop)).toEqual(left);
});

test("execution view requests a method then renders branches, loops and exception regions", async ({ desktop, projects }) => {
  await desktop.open(await projects.project("Navigation", navigationCode)); await desktop.view("execution");
  await expect(desktop.page.getByText("Select a method to see its execution flow.", { exact: true })).toBeVisible();
  await desktop.select("Flow(");
  await expect(desktop.page.locator(".execution-notice")).toContainText("Static control flow");
  await expect(desktop.page.locator(".execution-node--loop").first()).toBeVisible();
  await expect(desktop.page.locator(".execution-group").first()).toBeAttached();
  await expect(desktop.page.locator(".execution-view")).toContainText("return");
  await expect(desktop.page.locator(".execution-edge-label").filter({ hasText: /true/i }).first()).toBeAttached();
  await expect(desktop.page.locator(".execution-edge-label").filter({ hasText: /false/i }).first()).toBeAttached();
});

test("execution call navigation updates method source and breadcrumbs", async ({ desktop, projects }) => {
  await desktop.open(await projects.project()); await desktop.select("Root("); await desktop.view("execution");
  await desktop.editor(false); await desktop.graphReady();
  await desktop.page.getByRole("button", { name: /Open .*Caller.*→/ }).click();
  await expect(desktop.page.getByRole("navigation", { name: "Node traversal" })).toContainText("Caller");
  await desktop.editor(true);
  await expect(desktop.page.locator(".editor-heading")).toContainText("Caller");
});

test("execution block selection keeps the code panel closed until double-clicked", async ({ desktop, projects }) => {
  await desktop.open(await projects.project()); await desktop.select("Existing("); await desktop.view("execution");
  await desktop.editor(false); await desktop.graphReady();
  await desktop.page.getByRole("button", { name: "fit view", exact: true }).click(); await desktop.graphReady();
  await desktop.page.locator(".execution-node").filter({ hasText: "return" }).click();
  await expect(desktop.page.locator(".execution-node--selected")).toHaveCount(1);
  await expect(desktop.page.locator("#editor-panel")).toBeHidden();
  await desktop.page.locator(".execution-node--selected").dblclick();
  await expect(desktop.page.locator("#editor-panel")).toBeVisible();
  await expect(desktop.page.locator(".editor-heading")).toContainText("Existing");
  await expect(desktop.page.locator(".execution-node--selected")).toHaveCount(1);
});

test("saved edits replace execution results and maintain matching source", async ({ desktop, projects }) => {
  const fixture = await projects.project();
  await desktop.open(fixture); await desktop.select("Existing("); await desktop.view("execution");
  await expect(desktop.page.locator(".execution-view")).toContainText("1");
  const mark = await desktop.mark(); await fs.writeFile(fixture.source, before.replace("=> 1", "=> 888"));
  await desktop.indexedSince(mark);
  await expect(desktop.page.locator(".execution-view")).toContainText("888");
  await expect(desktop.page.locator(".execution-notice")).toContainText("Static control flow");
  await expect(desktop.page.locator(".method-editor .view-lines")).toContainText("888");
});

test("interface declarations show an unavailable execution state", async ({ desktop, projects }) => {
  await desktop.open(await projects.project("Contract", "public interface IContract { int Abstract(); }"));
  await desktop.select("Abstract("); await desktop.view("execution");
  await expect(desktop.page.locator(".execution-empty")).toContainText(/unavailable|body|abstract/i);
  await expect(desktop.page.locator(".execution-node")).toHaveCount(0);
});
