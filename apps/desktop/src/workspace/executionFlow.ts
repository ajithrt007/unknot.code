import type { MethodFlow, MethodSource } from "../domain/method";

// Indexed text starts at the declaration's first token. Editor text retains its indentation.
export function flowMatchesSource(result: MethodFlow, source: MethodSource | null): boolean {
  if (!source || source.start_line !== result.location.start_line) return false;
  const lines = source.code.replace(/\r\n/g, "\n").split("\n");
  const count = result.location.end_line - result.location.start_line + 1;
  if (lines.length !== count) return false;
  lines[lines.length - 1] = lines[lines.length - 1].slice(0, result.location.end_column - 1);
  lines[0] = lines[0].slice(result.location.start_column - 1);
  return lines.join("\n") === result.source_text.replace(/\r\n/g, "\n");
}
