import { randomUUID } from "node:crypto";
import { PostHog } from "posthog-node";
import * as vscode from "vscode";

declare const UNKNOT_POSTHOG_TOKEN: string;
declare const UNKNOT_POSTHOG_HOST: string;

type GraphEvent =
  | { name: "graph_opened" | "graph_node_selected" | "graph_source_opened" | "graph_pan_used" }
  | { name: "graph_load_completed"; outcome: "success" | "unavailable"; duration: number };

function durationRange(ms: number): string {
  if (ms < 250) return "under_250ms";
  if (ms < 1000) return "250_to_999ms";
  if (ms < 3000) return "1_to_3s";
  return "over_3s";
}

export class GraphTelemetry implements vscode.Disposable {
  private session?: { id: string; stop: AbortController; client: PostHog };
  private readonly subscriptions = [
    vscode.env.onDidChangeTelemetryEnabled(() => this.checkSettings()),
    vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration("unknotCode.telemetry.enabled") || event.affectsConfiguration("telemetry.telemetryLevel")) {
        this.checkSettings();
      }
    }),
  ];

  constructor(private readonly version: string) {}

  track(event: GraphEvent): void {
    if (!this.enabled()) return;
    const session = this.session ??= this.startSession();
    const properties: Record<string, string> = { source: "vscode", extension_version: this.version };
    if (event.name === "graph_load_completed") {
      properties.outcome = event.outcome;
      properties.duration_range = durationRange(event.duration);
    }
    void session.client.captureImmediate({
      event: event.name,
      distinctId: session.id,
      options: { process_person_profile: false },
      disableGeoip: true,
      properties,
    }).catch(() => { /* Usage data is optional, including when offline. */ });
  }

  dispose(): void {
    this.stopSession();
    for (const subscription of this.subscriptions) subscription.dispose();
  }

  private enabled(): boolean {
    return Boolean(UNKNOT_POSTHOG_TOKEN)
      && vscode.env.isTelemetryEnabled
      && vscode.workspace.getConfiguration("telemetry").get("telemetryLevel", "all") === "all"
      && vscode.workspace.getConfiguration("unknotCode.telemetry").get("enabled", false);
  }

  private checkSettings(): void {
    if (!this.enabled()) this.stopSession();
  }

  private stopSession(): void {
    this.session?.stop.abort();
    this.session = undefined;
  }

  private startSession() {
    const stop = new AbortController();
    const client = new PostHog(UNKNOT_POSTHOG_TOKEN, {
      host: UNKNOT_POSTHOG_HOST,
      enableExceptionAutocapture: false,
      fetchRetryCount: 0,
      requestTimeout: 3000,
      fetch: (url, options) => {
        if (stop.signal.aborted || !this.enabled()) return Promise.reject(new Error("Usage data is disabled."));
        const { signal, ...rest } = options;
        const signals = signal ? [stop.signal, signal] : [stop.signal];
        return fetch(url, { ...rest, redirect: "error", signal: AbortSignal.any(signals) });
      },
    });
    return { id: randomUUID(), stop, client };
  }
}
