import { useMemo, useState } from "react";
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

const CONTEXT_LINES = 2;

export function Redline({ before, after }: { before: string; after: string }) {
  const change = useMemo(() => wordChanges(before, after), [before, after]);
  // Diff indices identify folds only within this comparison.
  const [folds, setFolds] = useState(() => ({ change, expanded: new Set<number>() }));
  if (folds.change !== change) setFolds({ change, expanded: new Set() });
  const { expanded } = folds;
  const hasEdits = !!change?.some(([sign]) => sign !== 0);

  return (
    <pre className="redline">
      {change ? (
        change.map(([sign, part], i) => {
          if (sign === 1) return <ins key={i}>{part}</ins>;
          if (sign === -1) return <del key={i}>{part}</del>;
          if (!hasEdits || expanded.has(i)) return part;
          const lines = part.split("\n");
          const isFirst = i === 0;
          const isLast = i === change.length - 1;
          const keepHead = isFirst ? 0 : CONTEXT_LINES;
          const keepTail = isLast ? 0 : CONTEXT_LINES;
          const hiddenCount = lines.length - keepHead - keepTail;
          if (hiddenCount < 5) return part;
          const head = keepHead ? lines.slice(0, keepHead).join("\n") + "\n" : "";
          const tail = keepTail ? "\n" + lines.slice(lines.length - keepTail).join("\n") : "";
          return (
            <span key={i}>
              {head}
              <button
                type="button"
                className="redline-fold"
                onClick={() => setFolds((prev) => ({ change, expanded: new Set(prev.expanded).add(i) }))}
              >
                Show {hiddenCount} unchanged {hiddenCount === 1 ? "line" : "lines"}
              </button>
              {tail}
            </span>
          );
        })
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
