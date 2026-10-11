import { promises as fs } from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import type { AppSettings } from "./types";

export class AppSettingsStore {
  private settings: AppSettings = { ai_features_enabled: false };
  private writes: Promise<unknown> = Promise.resolve();
  private file: string;
  constructor(userData: string) { this.file = path.join(userData, "app-settings.json"); }

  async load(): Promise<void> {
    try {
      const value = JSON.parse(await fs.readFile(this.file, "utf8"));
      this.settings = { ai_features_enabled: value?.ai_features_enabled === true };
    } catch { this.settings = { ai_features_enabled: false }; }
  }
  async flush(): Promise<void> { await this.writes.catch(() => undefined); }
  get(): AppSettings { return { ...this.settings }; }

  async setAIEnabled(enabled: boolean): Promise<AppSettings> {
    if (typeof enabled !== "boolean") throw new Error("AI features must be enabled or disabled.");
    const operation = this.writes.catch(() => undefined).then(async () => {
      const next = { ...this.settings, ai_features_enabled: enabled };
      const temporary = `${this.file}.${randomUUID()}.tmp`;
      try {
        await fs.mkdir(path.dirname(this.file), { recursive: true });
        await fs.writeFile(temporary, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
        await fs.rename(temporary, this.file);
        this.settings = next;
        return { ...next };
      } finally { await fs.unlink(temporary).catch(() => undefined); }
    });
    this.writes = operation;
    return operation;
  }
}
