import { test, expect } from "./fixtures";
import { promises as fs } from "node:fs";
import * as path from "node:path";

test("Python projects show source, call navigation, execution flow and watched updates", async ({ desktop, projects }) => {
  const directory = path.join(projects.root, "PythonExample");
  await fs.mkdir(directory);
  const source = path.join(directory, "main.py");
  await fs.writeFile(source, `def target(value):\n    return value + 1\n\ndef run(value):\n    if value:\n        return target(value)\n    return 0\n`);
  await desktop.open(directory);
  await desktop.select("run(");
  await expect(desktop.page.locator(".method-editor .view-lines")).toContainText("target(value)");
  await desktop.view("execution");
  await expect(desktop.page.locator(".execution-node--condition").first()).toBeVisible();
  await expect(desktop.page.locator(".execution-view")).toContainText("target");
  await desktop.editor(false);
  await desktop.page.getByRole("button", { name: /Open .*target.*→/ }).click();
  await expect(desktop.page.getByRole("navigation", { name: "Node traversal" })).toContainText("target");
  const mark = await desktop.mark();
  await fs.writeFile(source, `def target(value):\n    return value + 2\n\ndef run(value):\n    if value:\n        return target(value)\n    return 0\n`);
  await desktop.indexedSince(mark);
  await desktop.select("target(");
  await expect(desktop.page.locator(".method-editor .view-lines")).toContainText("value + 2");
});
