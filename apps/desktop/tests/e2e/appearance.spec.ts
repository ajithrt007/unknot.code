import { test, expect } from "./fixtures";
import { before } from "./projects";

test("focus, caller and callee colours come from the shared palette", async ({ desktop, projects }) => {
  const { GRAPH_COLORS } = await import("../../src/graph/colors");
  await desktop.open(await projects.project()); await desktop.select("Caller(");
  const colours = await desktop.page.evaluate(palette => {
    const probe = document.createElement("span"); document.body.append(probe);
    const result: Record<string, string> = {};
    for (const [key, value] of Object.entries(palette)) { probe.style.color = value; result[key] = getComputedStyle(probe).color; }
    probe.remove(); return result;
  }, { focus: GRAPH_COLORS.focus, caller: GRAPH_COLORS.caller, callee: GRAPH_COLORS.callee });
  await expect(desktop.page.locator(".method-node--selected")).toHaveCSS("border-color", colours.focus);
  await expect(desktop.page.locator(".method-node--caller")).toHaveCSS("border-color", colours.caller);
  for (const node of await desktop.page.locator(".method-node--callee").all()) await expect(node).toHaveCSS("border-color", colours.callee);
});

test("fixed cards show parameter types and names and scroll overflowing labels on hover, focus and selection", async ({ desktop, projects }) => {
  const name = "MethodWithAnIntentionallyVeryLongName".repeat(5);
  const code = `public class LongLabels { public int Root() => ${name}(1, "text"); public int ${name}(int value, string label) => value + label.Length; }`;
  await desktop.open(await projects.project("LongLabels", code)); await desktop.select("Root("); await desktop.editor(false);
  await desktop.page.getByRole("button", { name: "fit view", exact: true }).click(); await desktop.graphReady();
  const nodes = desktop.page.getByTestId("method-node");
  for (const node of await nodes.all()) {
    await expect(node).toHaveCSS("width", "420px");
    // Scrolling labels must occupy the same height as the original plain text.
    const heights = await node.evaluate(element => {
      const original = element.cloneNode(true) as HTMLElement;
      original.style.visibility = "hidden";
      for (const label of original.querySelectorAll(".marquee")) label.replaceWith("Compact label");
      element.parentElement!.append(original);
      const result = { actual: element.clientHeight, original: original.clientHeight, explicit: (element as HTMLElement).style.height };
      original.remove();
      return result;
    });
    expect(heights.actual).toBe(heights.original);
    expect(heights.explicit).toBe("");
  }
  const height = await nodes.first().evaluate(element => getComputedStyle(element).height);
  const long = nodes.filter({ hasText: name });
  const marquee = long.locator(".method-node__name .marquee");
  await expect(marquee).toHaveAttribute("title", name + "(int value, string label)");
  await expect(marquee).toHaveClass(/marquee--overflow/);
  await long.hover();
  await expect(marquee.locator(".marquee__track")).toHaveCSS("animation-play-state", "running");
  const transform = await marquee.locator(".marquee__track").evaluate(e => getComputedStyle(e).transform);
  await expect.poll(() => marquee.locator(".marquee__track").evaluate(e => getComputedStyle(e).transform)).not.toBe(transform);
  await desktop.page.mouse.move(10, 10);
  await expect(marquee.locator(".marquee__track")).toHaveCSS("animation-name", "none");
  await expect(marquee.locator(".marquee__track")).toHaveCSS("transform", "none");
  await long.locator("xpath=..").focus();
  await expect(marquee.locator(".marquee__track")).toHaveCSS("animation-name", "graph-marquee");
  await expect.poll(() => marquee.locator(".marquee__track").evaluate(e => getComputedStyle(e).transform)).not.toBe("none");
  await desktop.page.getByRole("button", { name: "fit view", exact: true }).focus();
  await expect(marquee.locator(".marquee__track")).toHaveCSS("animation-name", "none");
  await expect(marquee.locator(".marquee__track")).toHaveCSS("transform", "none");
  await long.click(); await desktop.graphReady(); await desktop.page.mouse.move(10, 10);
  await expect(marquee.locator(".marquee__track")).toHaveCSS("animation-play-state", "running");
  await expect(long).toHaveCSS("width", "420px"); await expect(long).toHaveCSS("height", height);
  const screenshot = desktop.info.outputPath("fixed-method-cards.png");
  await desktop.page.screenshot({ path: screenshot });
  await desktop.info.attach("Fixed method cards", { path: screenshot, contentType: "image/png" });
  await desktop.select("Root(");
  await desktop.page.getByRole("button", { name: "fit view", exact: true }).focus();
  await desktop.page.mouse.move(10, 10);
  await expect(marquee.locator(".marquee__track")).toHaveCSS("animation-name", "none");
  await expect(marquee.locator(".marquee__track")).toHaveCSS("transform", "none");
});

for (const view of ["default", "diff-uncommitted", "diff-branch", "execution"]) {
  test("double-click toggles the code panel and drag pans in " + view, async ({ desktop, projects }) => {
    await desktop.open(await projects.repo(before.replace("=> 1", "=> 3")));
    await desktop.select("Existing(");
    if (view === "diff-branch") await desktop.target("refs/heads/main");
    await desktop.view(view);
    if (view.startsWith("diff")) await desktop.diff();
    await desktop.editor(false); await desktop.graphReady();
    const node = view === "execution" ? desktop.page.locator(".execution-node").filter({ hasText: "return" })
      : desktop.page.getByTestId("method-node").filter({ hasText: "Existing(" });
    await node.dblclick();
    await expect(desktop.page.locator("#editor-panel")).toBeVisible();
    await desktop.graphReady(); await node.dblclick();
    await expect(desktop.page.locator("#editor-panel")).toBeHidden();
    await desktop.graphReady();
    const canvas = desktop.page.locator(view === "execution" ? ".execution-canvas" : ".graph-view");
    const viewport = desktop.page.locator(".react-flow:visible .react-flow__viewport");
    const initial = await viewport.getAttribute("style");
    const box = (await canvas.boundingBox())!;
    await desktop.page.mouse.move(box.x + 70, box.y + box.height - 120); await desktop.page.mouse.down();
    await desktop.page.mouse.move(box.x + 180, box.y + box.height - 160, { steps: 15 }); await desktop.page.mouse.up();
    await desktop.graphReady(); expect(await viewport.getAttribute("style")).not.toBe(initial);
  });
}

test("execution breadcrumbs record individual blocks and return to an earlier visit", async ({ desktop, projects }) => {
  await desktop.open(await projects.project()); await desktop.select("Existing("); await desktop.view("execution");
  await desktop.editor(false); await desktop.graphReady();
  await desktop.page.getByRole("button", { name: "fit view", exact: true }).click(); await desktop.graphReady();
  await desktop.page.locator(".execution-node--entry").click();
  await desktop.editor(false); await desktop.graphReady();
  await desktop.page.locator(".execution-node").filter({ hasText: "return" }).click();
  const trail = desktop.page.getByRole("navigation", { name: "Execution block traversal" });
  await expect(trail.getByRole("button")).toHaveCount(2);
  await expect(trail.getByRole("button").last()).toHaveAttribute("aria-current", "location");
  await desktop.editor(true);
  await desktop.graphReady();
  const block = (await desktop.page.locator(".execution-node--selected").boundingBox())!;
  const editor = (await desktop.page.locator("#editor-panel").boundingBox())!;
  expect(block.x + block.width).toBeLessThanOrEqual(editor.x);
  const screenshot = desktop.info.outputPath("execution-block-breadcrumbs.png");
  await desktop.page.screenshot({ path: screenshot });
  await desktop.info.attach("Execution block breadcrumbs", { path: screenshot, contentType: "image/png" });
  await trail.getByRole("button").first().click();
  await expect(trail.getByRole("button")).toHaveCount(1);
  await expect(desktop.page.locator(".execution-node--selected")).toHaveClass(/execution-node--entry/);
  await desktop.select("Caller(");
  await expect(trail.getByRole("button")).toHaveCount(0);
});
