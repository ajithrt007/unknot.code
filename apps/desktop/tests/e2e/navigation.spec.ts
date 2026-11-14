import { test, expect, type Desktop } from "./fixtures";
import { navigationCode } from "./projects";
import { promises as fs } from "node:fs";

test.beforeEach(async ({ desktop, projects }) => {
  await desktop.open(await projects.project("Navigation", navigationCode));
});

test("explorer expands, collapses, filters overloads and recovers from no matches", async ({ desktop }) => {
  const page = desktop.page;
  await page.getByRole("button", { name: "Expand all classes", exact: true }).click();
  await expect(page.locator(".class-tree__method").filter({ hasText: "Existing(" })).toHaveCount(2);
  await page.getByRole("button", { name: "Collapse all classes", exact: true }).click();
  await expect(page.locator(".class-tree__method")).toHaveCount(0);
  await page.locator(".class-tree__class-row").filter({ hasText: "Worker" }).filter({ hasNotText: "IWorker" }).click();
  await expect(page.locator(".class-tree__method").filter({ hasText: "Root(" })).toHaveCount(1);
  const input = page.getByRole("textbox", { name: "Search classes and methods" });
  await input.fill("Existing");
  await expect(page.locator(".class-tree__method")).toHaveCount(2);
  await input.fill("nothingMatchesThis");
  await expect(page.getByText("No matching names.")).toBeVisible();
  await input.fill(""); await desktop.select("Root(");
});

test("search supports keyboard selection, highlighting, no results and dismissal", async ({ desktop }) => {
  const page = desktop.page;
  await page.keyboard.press(process.platform === "darwin" ? "Meta+Shift+f" : "Control+Shift+f");
  const dialog = page.getByRole("dialog", { name: "Search methods", exact: true });
  const input = dialog.getByRole("textbox");
  await expect(input).toBeFocused();
  await expect(dialog).toContainText("Type to search");
  await input.fill("value + 1");
  await expect(dialog.locator(".search-palette__item")).toHaveCount(1);
  await expect(dialog.locator("mark")).toContainText("value + 1");
  await expect(dialog).toContainText(/Code.cs:\d+/);
  await input.press("ArrowDown"); await input.press("ArrowUp"); await input.press("Enter");
  await expect(dialog).toHaveCount(0);
  await expect(page.locator(".editor-heading")).toContainText("Existing");
  await page.getByRole("button", { name: /^Search / }).click();
  await dialog.getByRole("textbox").fill("noSuchSourceText");
  await expect(dialog).toContainText("0 results");
  await dialog.getByRole("textbox").press("Escape");
  await expect(dialog).toHaveCount(0);
  await page.getByRole("button", { name: /^Search / }).click();
  await page.locator(".search-overlay").click({ position: { x: 5, y: 5 } });
  await expect(dialog).toHaveCount(0);
});

test("rapid search changes show only the latest query", async ({ desktop }) => {
  await desktop.page.getByRole("button", { name: /^Search / }).click();
  const dialog = desktop.page.getByRole("dialog", { name: "Search methods" });
  await dialog.getByRole("textbox").fill("Existing");
  await dialog.getByRole("textbox").fill("Disconnected");
  await expect(dialog.locator(".search-palette__item")).toHaveCount(1);
  await expect(dialog.locator(".search-palette__item")).toContainText("Disconnected");
  await dialog.getByRole("textbox").fill("");
  await expect(dialog.locator(".search-palette__item")).toHaveCount(0);
});

test("method selection loads callers and callees and traverses breadcrumbs", async ({ desktop }) => {
  await desktop.select("Caller(");
  await expect(desktop.page.getByTestId("method-node").filter({ hasText: "Root(" })).toHaveCount(1);
  await expect(desktop.page.getByTestId("method-node").filter({ hasText: "Existing(int" })).toHaveCount(1);
  await desktop.clickNode("Existing(int");
  const trail = desktop.page.getByRole("navigation", { name: "Node traversal" });
  await expect(trail.getByRole("button")).toHaveCount(2);
  await trail.getByRole("button").first().click();
  await expect(desktop.page.locator(".editor-heading")).toContainText("Caller");
  await expect(trail.getByRole("button")).toHaveCount(1);
});

test("cyclic callers terminate and disconnected roots have finite non-overlapping positions", async ({ desktop }) => {
  await desktop.select("CycleA(");
  await expect(desktop.page.getByTestId("method-node")).toHaveCount(2);
  await desktop.clickNode("CycleB(");
  await expect(desktop.page.getByTestId("method-node")).toHaveCount(2);
  await desktop.select("Disconnected(");
  await desktop.editor(false);
  await desktop.graphReady();
  const boxes = await desktop.page.getByTestId("method-node").evaluateAll(nodes => nodes.map(n => {
    const r = n.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height };
  }));
  for (const box of boxes) expect(Object.values(box).every(Number.isFinite)).toBeTruthy();
  for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) {
    const a = boxes[i], b = boxes[j];
    expect(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y).toBeTruthy();
  }
});

test("implements and dispatch connections are included in the selected method context", async ({ desktop }) => {
  await desktop.page.getByRole("button", { name: "Expand all classes", exact: true }).click();
  await desktop.page.locator(".class-tree__class").filter({ hasNot: desktop.page.locator(".class-tree__class-row").filter({ hasText: "IWorker" }) })
    .locator(".class-tree__method").filter({ hasText: "Work(int" }).click();
  await expect(desktop.page.locator(".editor-heading")).toContainText("Work");
  await expect(desktop.page.getByTestId("method-node").filter({ hasText: "Dispatch(" })).toHaveCount(1);
  await expect(desktop.page.locator(".react-flow__edge")).not.toHaveCount(0);
});

test("read-only source preserves disk content and supports folding and reload", async ({ desktop, projects }) => {
  await desktop.select("Flow(");
  const editor = desktop.page.locator(".method-editor .monaco-editor").first();
  await editor.click({ position: { x: 160, y: 40 } });
  await desktop.page.keyboard.type("SHOULD_NOT_EDIT");
  expect(await fs.readFile(projects.root + "/Navigation/Code.cs", "utf8")).toBe(navigationCode);
  await expect(editor).not.toContainText("SHOULD_NOT_EDIT");
  await desktop.page.getByRole("button", { name: "Fold all", exact: true }).click();
  await desktop.page.getByRole("button", { name: "Unfold all", exact: true }).click();
  await desktop.page.getByRole("button", { name: "Reload source", exact: true }).click();
  await expect(desktop.page.locator(".method-editor .view-lines")).toContainText("Flow");
});

async function referencePoint(desktop: Desktop, word: string) {
  return desktop.page.locator(".method-editor .view-lines").evaluate((root, word) => {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode, at = node.textContent?.indexOf(word) ?? -1;
      if (at < 0) continue;
      const range = document.createRange(); range.setStart(node, at); range.setEnd(node, at + word.length);
      const rect = range.getBoundingClientRect();
      return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    }
    throw new Error("Reference is not rendered: " + word);
  }, word);
}

test("modifier hover and click navigate semantic method references", async ({ desktop }) => {
  await desktop.select("Root(");
  await expect(desktop.page.locator(".method-editor .view-lines")).toContainText("Caller");
  const point = await referencePoint(desktop, "Caller");
  await desktop.page.mouse.move(point.x - 2, point.y);
  await desktop.page.keyboard.down(process.platform === "darwin" ? "Meta" : "Control");
  await expect(async () => {
    await desktop.page.mouse.move(point.x, point.y);
    await desktop.page.mouse.move(point.x + 1, point.y);
    await expect(desktop.page.locator(".method-reference-link")).toBeVisible({ timeout: 1000 });
  }).toPass();
  await desktop.page.mouse.click(point.x, point.y);
  await desktop.page.keyboard.up(process.platform === "darwin" ? "Meta" : "Control");
  await expect(desktop.page.locator(".editor-heading")).toContainText("Caller");
  await expect(desktop.page.getByRole("navigation", { name: "Node traversal" }).getByRole("button")).toHaveCount(2);
});

test("panel toggles and keyboard resizing persist across restart", async ({ desktop, projects }) => {
  const divider = desktop.page.getByRole("separator", { name: "Resize explorer", exact: true });
  const width = Number(await divider.getAttribute("aria-valuenow"));
  await divider.focus(); await divider.press("ArrowRight");
  await expect.poll(async () => Number(await divider.getAttribute("aria-valuenow"))).toBeGreaterThan(width);
  const resized = await divider.getAttribute("aria-valuenow");
  await desktop.editor(false);
  await desktop.page.getByRole("button", { name: "Toggle explorer", exact: true }).click();
  await expect(desktop.page.locator("#explorer-panel")).toBeHidden();
  await desktop.restart();
  await desktop.open(projects.root + "/Navigation/Navigation.csproj");
  await expect(desktop.page.locator("#editor-panel")).toBeHidden();
  await expect(desktop.page.locator("#explorer-panel")).toBeHidden();
  await desktop.page.getByRole("button", { name: "Toggle explorer", exact: true }).click();
  await expect(desktop.page.getByRole("separator", { name: "Resize explorer", exact: true })).toHaveAttribute("aria-valuenow", resized!);
});

test("mouse resizing and a narrow window preserve accessible controls", async ({ desktop }) => {
  await desktop.size(1600, 900);
  const divider = desktop.page.getByRole("separator", { name: "Resize code editor", exact: true });
  const before = Number(await divider.getAttribute("aria-valuenow"));
  const box = (await divider.boundingBox())!;
  await desktop.page.mouse.move(box.x + 3, box.y + 100);
  await desktop.page.mouse.down(); await desktop.page.mouse.move(box.x - 120, box.y + 100, { steps: 12 }); await desktop.page.mouse.up();
  await expect.poll(async () => Number(await divider.getAttribute("aria-valuenow"))).toBeGreaterThan(before);
  await desktop.size(800, 600);
  await expect(desktop.page.getByRole("combobox", { name: "View", exact: true })).toBeVisible();
  expect(await desktop.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
});
