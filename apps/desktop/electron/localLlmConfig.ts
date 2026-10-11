import { promises as fs } from "node:fs";
import * as path from "node:path";
import { parseEnv } from "node:util";

export interface LocalLlmConfig {
  executable?: string;
  model?: string;
  configError?: string;
}

/** Load in Electron, so VS Code and direct launches do not depend on a shell script. */
export async function localLlmConfig(appPath: string, userData: string, packaged: boolean,
  environment: NodeJS.ProcessEnv = process.env): Promise<LocalLlmConfig> {
  if (environment.UNKNOT_CODE_LLAMA_SERVER !== undefined && environment.UNKNOT_CODE_LLM_MODEL !== undefined) {
    return { executable: environment.UNKNOT_CODE_LLAMA_SERVER, model: environment.UNKNOT_CODE_LLM_MODEL };
  }
  const configPath = path.join(packaged ? userData : path.resolve(appPath, "../.."), ".env.local");
  let values: NodeJS.ProcessEnv = {};
  try {
    values = parseEnv(await fs.readFile(configPath, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      return { configError: `Could not read local explanation configuration: ${configPath}` };
    }
  }
  return {
    executable: environment.UNKNOT_CODE_LLAMA_SERVER ?? values.UNKNOT_CODE_LLAMA_SERVER,
    model: environment.UNKNOT_CODE_LLM_MODEL ?? values.UNKNOT_CODE_LLM_MODEL,
  };
}
