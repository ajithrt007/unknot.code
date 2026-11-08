import type { ExplanationResult } from "../domain/method";

/** Owns a single UI request; late replies can never update a newer selection. */
export class ExplanationSession {
  private requestId: string | null = null;
  constructor(private cancelRequest: (id: string) => Promise<void>) {}
  cancel(): void {
    const previous = this.requestId;
    this.requestId = null;
    if (previous) void this.cancelRequest(previous).catch(() => undefined);
  }
  async run(requestId: string, request: () => Promise<ExplanationResult>, apply: (result: ExplanationResult) => void): Promise<void> {
    this.cancel();
    this.requestId = requestId;
    try {
      const result = await request();
      if (this.requestId === requestId && result.request_id === requestId) apply(result);
    } catch {
      if (this.requestId === requestId) apply({ request_id: requestId, error: { code: "runtime", message: "Local explanation failed. Select the code again to retry." } });
    } finally { if (this.requestId === requestId) this.requestId = null; }
  }
}
