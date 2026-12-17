import React from "react";
import { highlightRanges } from "../../src/searchExcerpt";

export function mark(text: string, query: string) {
  const ranges = highlightRanges(text, query);
  if (!ranges.length) return text;
  const parts: React.ReactNode[] = [];
  let cursor = 0;
  for (const { start, end } of ranges) {
    parts.push(text.slice(cursor, start), <mark key={start}>{text.slice(start, end)}</mark>);
    cursor = end;
  }
  parts.push(text.slice(cursor));
  return parts;
}
