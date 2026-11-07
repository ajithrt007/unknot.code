export interface AIAsset {
  name: string;
  url: string;
  bytes: number;
  sha256: string;
  installedBytes: number;
  archive?: "tar.gz" | "zip";
  executable?: string;
}

const release = "https://github.com/ggml-org/llama.cpp/releases/download/b11429/";
const runtime = (platform: string, bytes: number, sha256: string, installedBytes: number, windows = false): AIAsset => {
  const name = `llama-b11429-bin-${platform}.${windows ? "zip" : "tar.gz"}`;
  return { name, url: release + name, bytes, sha256, installedBytes,
    archive: windows ? "zip" : "tar.gz", executable: windows ? "llama-server.exe" : "llama-server" };
};

export const aiRuntimes: Record<string, AIAsset> = {
  "darwin-arm64": runtime("macos-arm64", 11971406, "740288ec6887be94280a5dfa25b5e23a78285cab104519e6c7e218904ee82459", 32 * 1024 ** 2),
  "darwin-x64": runtime("macos-x64", 11487431, "29ac3ea02be6bd143e824973f2cc5fa74bc4094393a9eaab0ff6814f19dd8522", 32 * 1024 ** 2),
  "linux-x64": runtime("ubuntu-x64", 17693462, "f6d25dde8f51133143d1453da4fd5f73b145127177612a283bf7995957af3392", 48 * 1024 ** 2),
  "win32-x64": runtime("win-cpu-x64", 19398918, "1283323272b04cd07905816a597a0da810918102de958f4ff6f7bbaa70ed2efe", 52 * 1024 ** 2, true),
};

export const aiModel: AIAsset = {
  name: "qwen2.5-coder-1.5b-instruct-q4_k_m.gguf",
  url: "https://huggingface.co/Qwen/Qwen2.5-Coder-1.5B-Instruct-GGUF/resolve/2ab9f8f42af02fc212effaef7c4850c885e965f4/qwen2.5-coder-1.5b-instruct-q4_k_m.gguf",
  bytes: 1117320768,
  installedBytes: 1117320768,
  sha256: "cc324af070c2ecbfd324a30884d2f951a7ff756aba85cb811a6ec436933bb046",
};

export const aiStorageHeadroom = 256 * 1024 ** 2;
