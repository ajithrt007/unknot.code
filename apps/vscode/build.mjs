import { build, context } from "esbuild";
import { copyFile, mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL(".", import.meta.url));
const require = createRequire(import.meta.url);
const watching = process.argv.includes("--watch");
const debug = watching || process.argv.includes("--debug");
const projectToken = process.env.UNKNOT_POSTHOG_TOKEN?.trim() || "";
if (projectToken && !/^phc_[a-zA-Z0-9_-]+$/.test(projectToken)) {
  throw new Error("UNKNOT_POSTHOG_TOKEN must be a public PostHog project token (phc_).");
}
const endpoint = new URL(process.env.UNKNOT_POSTHOG_HOST || "https://eu.i.posthog.com");
if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password
    || endpoint.pathname !== "/" || endpoint.search || endpoint.hash) {
  throw new Error("UNKNOT_POSTHOG_HOST must be an HTTPS origin.");
}

const options = { absWorkingDir: root, bundle: true, minify: !debug, sourcemap: debug ? "inline" : false, logLevel: "info" };
const builds = [
  {
    ...options,
    entryPoints: ["src/extension.ts"],
    outfile: "dist/extension.cjs",
    platform: "node",
    target: "node22",
    external: ["vscode"],
    define: {
      UNKNOT_POSTHOG_TOKEN: JSON.stringify(projectToken),
      UNKNOT_POSTHOG_HOST: JSON.stringify(endpoint.origin),
    },
  },
  {
    ...options,
    entryPoints: ["src/webview/Graph.tsx"],
    outfile: "dist/graph.js",
    platform: "browser",
    target: "chrome130",
    jsx: "automatic",
    // The shared desktop pan hook must use the webview's React instance.
    alias: {
      react: dirname(require.resolve("react/package.json")),
      "react-dom": dirname(require.resolve("react-dom/package.json")),
    },
  },
];

await mkdir(new URL("dist/", import.meta.url), { recursive: true });
await copyFile(new URL("../desktop/build/icon.png", import.meta.url), new URL("dist/icon.png", import.meta.url));
if (watching) {
  for (const options of builds) await (await context(options)).watch();
} else {
  await Promise.all(builds.map(options => build(options)));
}
