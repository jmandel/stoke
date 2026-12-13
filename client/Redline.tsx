import { useMemo } from "react";
import diff from "fast-diff";

// Give fast-diff one UTF-16 unit per token so shared suffixes don't split
// replacements inside words. The length limit keeps ids below surrogate range.
export function wordChanges(before: string, after: string): diff.Diff[] | null {
  if (before.length + after.length >= 50000) return null;
  const ids = new Map<string, number>(),
    words: string[] = [];
  function encode(text: string) {
    return text.replace(/[\p{L}\p{M}\p{N}_]+|[^]/gu, (token) => {
      let id = ids.get(token);
      if (id === undefined) {
        id = words.length;
        ids.set(token, id);
        words.push(token);
      }
      return String.fromCharCode(id);
    });
  }
  const left = encode(before),
    right = encode(after);
  // Avoid quadratic work on a wholesale replacement.
  const shorter = Math.min(left.length, right.length);
  let shared = 0, suffix = 0;
  while (shared < shorter && left[shared] === right[shared]) shared++;
  while (shared + suffix < shorter && left.at(-1 - suffix) === right.at(-1 - suffix)) suffix++;
  shared += suffix;
  if ((left.length - shared) * (right.length - shared) > 16_000_000) return null;
  return diff(left, right).map(([sign, part]) => [sign, part.replace(/[^]/g, (c) => words[c.charCodeAt(0)])]);
}

export function Redline({ before, after }: { before: string; after: string }) {
  const change = useMemo(() => wordChanges(before, after), [before, after]);
  return (
    <pre className="redline">
      {change ? (
        change.map(([sign, part], i) =>
          sign === 1 ? <ins key={i}>{part}</ins> : sign === -1 ? <del key={i}>{part}</del> : part,
        )
      ) : (
        <>
          <del>{before}</del>
          {"\n"}
          <ins>{after}</ins>
        </>
      )}
    </pre>
  );
}
