import { createReadStream } from "node:fs";

// NDJSON records end at LF. Bun's readline also splits at U+2028 and
// U+2029, both legal inside JSON strings such as imported page text.
export async function* archiveLines(path: string, onBytes?: (chunk: Buffer) => void) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let rest = "";
  for await (const chunk of createReadStream(path)) {
    onBytes?.(chunk);
    const lines = (rest + decoder.decode(chunk, { stream: true })).split("\n");
    rest = lines.pop()!;
    if (lines.length) yield lines;
  }
  if (rest + decoder.decode()) throw Error("Incomplete archive record");
}
