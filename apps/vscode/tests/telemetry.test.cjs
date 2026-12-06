const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const ts = require("typescript");

const code = ts.transpileModule(readFileSync(path.join(__dirname, "../src/telemetry.ts"), "utf8"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;

test("usage events require both settings and never create person profiles", async () => {
  let consent = false;
  let level = "all";
  let changeConfiguration;
  let options;
  const events = [];
  const requests = [];
  const disposable = { dispose() {} };
  const vscode = {
    env: {
      isTelemetryEnabled: true,
      onDidChangeTelemetryEnabled: () => disposable,
    },
    workspace: {
      onDidChangeConfiguration: listener => {
        changeConfiguration = listener;
        return disposable;
      },
      getConfiguration: scope => ({
        get: () => scope === "telemetry" ? level : consent,
      }),
    },
  };
  class PostHog {
    constructor(_token, configuration) {
      options = configuration;
    }
    captureImmediate(event) {
      events.push(event);
      return options.fetch("https://example.com/capture", {});
    }
  }
  const exports = {};
  const fetch = (_url, request) => {
    requests.push(request);
    return Promise.resolve(new Response());
  };
  new Function("exports", "require", "fetch", "UNKNOT_POSTHOG_TOKEN", "UNKNOT_POSTHOG_HOST", code)(
    exports,
    name => name === "vscode" ? vscode : name === "posthog-node" ? { PostHog } : require(name),
    fetch, "test-token", "https://example.com",
  );
  const telemetry = new exports.GraphTelemetry("0.4.0");
  telemetry.track({ name: "graph_opened" });
  assert.equal(events.length, 0, "The extension setting defaults to off");
  consent = true;
  level = "error";
  telemetry.track({ name: "graph_opened" });
  assert.equal(events.length, 0, "VS Code's error-only level blocks usage events");
  level = "all";
  vscode.env.isTelemetryEnabled = false;
  telemetry.track({ name: "graph_opened" });
  assert.equal(events.length, 0, "The global API can block usage events");

  vscode.env.isTelemetryEnabled = true;
  telemetry.track({ name: "graph_opened" });
  telemetry.track({ name: "graph_load_completed", outcome: "success", duration: 320 });
  assert.equal(events.length, 2);
  assert.equal(events[0].distinctId, events[1].distinctId);
  assert.deepEqual(events[1], {
    event: "graph_load_completed",
    distinctId: events[0].distinctId,
    options: { process_person_profile: false },
    disableGeoip: true,
    properties: { source: "vscode", extension_version: "0.4.0", outcome: "success", duration_range: "250_to_999ms" },
  });

  const priorClient = options;
  consent = false;
  changeConfiguration({ affectsConfiguration: () => true });
  assert.ok(requests.every(request => request.signal.aborted));
  await assert.rejects(priorClient.fetch("https://example.com/capture", {}), /disabled/);
  consent = true;
  telemetry.track({ name: "graph_opened" });
  assert.notEqual(events[2].distinctId, events[0].distinctId);
  telemetry.dispose();
});
