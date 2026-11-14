const { EventEmitter } = require("node:events");

// Explicit transitions let a test observe each intermediate state before advancing.
class ControlledAI {
  constructor(llm) {
    this.llm = llm;
    this.state = { revision: 0, enabled: false, status: "disabled", component: null,
      received_bytes: 0, total_bytes: null, installed_bytes: 1024 ** 3,
      required_free_bytes: 1024 ** 3, available_bytes: 4 * 1024 ** 3, error: null };
    this.cleared = 0;
  }
  snapshot() { return { ...this.state }; }
  getState() { return Promise.resolve(this.snapshot()); }
  transition(next) {
    this.state = { ...this.state, ...next, revision: this.state.revision + 1 };
    this.llm.setEnabled(this.state.enabled && this.state.status === "ready");
    this.onChange?.(this.snapshot());
  }
  setEnabled(enabled) { this.transition({ enabled, status: enabled ? "checking" : "disabled", error: null }); }
  retry() { this.transition({ status: "checking", error: null }); return this.getState(); }
  clearFiles() { this.cleared++; this.transition({ enabled: false, status: "disabled", received_bytes: 0, error: null }); }
  async close() { this.llm.setEnabled(false); }
}

class ControlledLlm {
  constructor() { this.enabled = false; this.requests = []; this.pending = new Map(); this.mode = "success"; }
  configure() {}
  setEnabled(value) { this.enabled = value; if (!value) for (const key of [...this.pending.keys()]) this.finish(key, true); }
  async status() { return { enabled: this.enabled, error: null }; }
  async unload() { this.setEnabled(false); }
  async close() { this.setEnabled(false); }
  async explain(owner, requestId, selection, prepare, verify) {
    const context = await prepare();
    const request = { owner, requestId, selection, method: context.method, cancelled: false, completed: false };
    this.requests.push(request);
    const key = owner + ":" + requestId;
    return new Promise(resolve => {
      this.pending.set(key, { request, resolve, verify });
      if (this.mode !== "hold") void this.finish(key);
    });
  }
  async finish(key, cancelled = false) {
    const item = this.pending.get(key);
    if (!item) return;
    this.pending.delete(key);
    item.request.cancelled = cancelled;
    item.request.completed = true;
    const request_id = item.request.requestId;
    if (cancelled) return item.resolve({ request_id, error: { code: "cancelled", message: "Explanation cancelled." } });
    if (this.mode === "error") return item.resolve({ request_id, error: { code: "runtime", message: "Local explanation failed. Select the code again to retry." } });
    try {
      await item.verify();
      item.resolve({ request_id, lines: ["Calls the fixture helper.", "Returns the computed result."] });
    } catch {
      item.resolve({ request_id, error: { code: "stale", message: "Source changed." } });
    }
  }
  cancel(owner, requestId) { void this.finish(owner + ":" + requestId, true); }
  cancelOwner(owner) { for (const key of this.pending.keys()) if (key.startsWith(owner + ":")) void this.finish(key, true); }
}

class ControlledUpdater extends EventEmitter {
  constructor() { super(); this.checks = 0; this.downloads = 0; }
  setFeedURL() {}
  async checkForUpdates() { this.checks++; this.emit("checking-for-update"); return null; }
  async downloadUpdate() { this.downloads++; return []; }
}
module.exports = { ControlledAI, ControlledLlm, ControlledUpdater };
