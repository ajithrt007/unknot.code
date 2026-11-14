import { test, expect } from "./fixtures";
import { promises as fs } from "node:fs";
import * as path from "node:path";

test("real local runtime starts, produces an explanation and cancels on disable", async ({ desktop, projects }) => {
  test.setTimeout(240_000);
  const assets = process.env.UNKNOT_E2E_AI_ASSETS;
  if (!assets || !path.isAbsolute(assets)) throw new Error("Set UNKNOT_E2E_AI_ASSETS to a dedicated, provisioned AI asset directory containing runtime/installation.json and model weights.");
  await fs.access(path.join(assets, "runtime", "installation.json"));
  await desktop.close();
  // Copy only assets into the private profile; never open or clear a personal profile.
  await fs.cp(assets, path.join(desktop.profile, "ai"), { recursive: true, verbatimSymlinks: true });
  await desktop.launch({ realAI: true });
  const fixture = await projects.project();
  await desktop.open(fixture);
  await desktop.page.getByRole("button", { name: "Settings", exact: true }).click();
  await desktop.page.getByRole("switch", { name: "Enable AI features", exact: true }).click();
  await expect(desktop.page.getByText("Local AI is ready.", { exact: true })).toBeVisible({ timeout: 120_000 });
  await desktop.page.getByRole("button", { name: "Fixture", exact: true }).click(); await desktop.select("Existing(");
  await expect(desktop.page.locator(".local-explanation-summary > div")).toHaveCount(2, { timeout: 90_000 });
  for (const line of await desktop.page.locator(".local-explanation-summary > div").allTextContents()) expect(line.trim().length).toBeGreaterThan(0);
  await desktop.select("Caller(");
  await desktop.page.getByRole("button", { name: "Settings", exact: true }).click();
  await desktop.page.getByRole("switch", { name: "Enable AI features", exact: true }).click();
  await expect(desktop.page.getByText("AI features are off.", { exact: true })).toBeVisible();
});
