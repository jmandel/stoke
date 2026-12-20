// Text differences in bounded time. fast-diff's time grows with the square of the text, and these run on
// the server's only thread: three unrelated 23 KB texts took 16 s to merge.
import diff from "fast-diff";

type Part = diff.Diff;
/** Texts whose lengths multiply to this or less go to fast-diff (under 1 ms). */
const SMALL = 100_000;
/** Steps one comparison may take beyond reading its texts. That finds about 250 changed characters or lines. */
const STEPS = 40_000;

/**
 * The same as fast-diff: what to keep, delete and insert to get from `a` to `b`. Large texts that differ
 * a lot are compared by line (`eol` ends one), then within the changed lines while the work allowed
 * lasts. After that a changed stretch is replaced whole, so the result is always right, if coarser.
 * Never splits a surrogate pair.
 */
export function boundedDiff(a: string, b: string, eol = "\n"): Part[] {
  if (a.length * b.length <= SMALL) return diff(a, b);
  const work = { left: SMALL };
  const out: Part[] = [];
  compare(a, b, work, out, eol);
  return out;
}

function push(out: Part[], op: Part[0], text: string) {
  if (!text) return;
  const last = out.at(-1);
  if (last?.[0] === op) last[1] += text;
  else out.push([op, text]);
}

const isHigh = (s: string, i: number) => (s.charCodeAt(i) & 0xfc00) === 0xd800;
const isLow = (s: string, i: number) => (s.charCodeAt(i) & 0xfc00) === 0xdc00;

/** `eol` is undefined within changed lines, which are not divided again. `work` is for all of them together. */
function compare(a: string, b: string, work: { left: number }, out: Part[], eol?: string) {
  const shorter = Math.min(a.length, b.length);
  let start = 0, end = 0;
  while (start < shorter && a.charCodeAt(start) === b.charCodeAt(start)) start++;
  if (start && isHigh(a, start - 1)) start--;
  while (end < shorter - start && a.charCodeAt(a.length - 1 - end) === b.charCodeAt(b.length - 1 - end)) end++;
  if (end && isLow(a, a.length - end)) end--;
  const x = a.slice(start, a.length - end), y = b.slice(start, b.length - end);
  push(out, diff.EQUAL, a.slice(0, start));
  changed(x, y, work, out, eol);
  push(out, diff.EQUAL, a.slice(a.length - end));
}

function changed(x: string, y: string, work: { left: number }, out: Part[], eol?: string) {
  if (x && y && x.length * y.length <= Math.min(SMALL, work.left)) {
    work.left -= x.length * y.length;
    for (const [op, text] of diff(x, y)) push(out, op, text);
    return;
  }
  if (x && y && (eol || work.left > 0)) {
    const chars = [Array.from(x), Array.from(y)];
    const limit = eol ? STEPS : Math.min(STEPS, work.left);
    const { same, steps } = shortest(codePoints(chars[0]), codePoints(chars[1]), limit);
    if (!eol) work.left -= steps;
    if (same) return assemble(chars[0], chars[1], same, out, (p, q) => { push(out, diff.DELETE, p); push(out, diff.INSERT, q); });
    if (eol) {
      const lines = [linesOf(x, eol), linesOf(y, eol)];
      const ids = new Map<string, number>();
      const [p, q] = lines.map((list) => Int32Array.from(list, (s) => ids.get(s) ?? (ids.set(s, ids.size), ids.size - 1)));
      const { same } = shortest(p, q, STEPS);
      if (same) return assemble(lines[0], lines[1], same, out, (p, q) => compare(p, q, work, out));
    }
  }
  push(out, diff.DELETE, x);
  push(out, diff.INSERT, y);
}

const codePoints = (chars: string[]) => Int32Array.from(chars, (c) => c.codePointAt(0)!);

function linesOf(text: string, eol: string): string[] {
  const lines = text.split(eol), last = lines.pop()!;
  return [...lines.map((l) => l + eol), ...(last ? [last] : [])];
}

/** The runs both lists keep, as [position in a, position in b, length]. */
type Runs = [number, number, number][];

function assemble(a: string[], b: string[], same: Runs, out: Part[], change: (x: string, y: string) => void) {
  let i = 0, j = 0;
  for (const [p, q, length] of [...same, [a.length, b.length, 0]]) {
    if (p > i || q > j) change(a.slice(i, p).join(""), b.slice(j, q).join(""));
    push(out, diff.EQUAL, a.slice(p, p + length).join(""));
    i = p + length;
    j = q + length;
  }
}

/**
 * Myers' shortest edit script, given up (no `same`) after `limit` steps. A step is one place tried, or
 * one equal item read past the length of the lists, so neither many changes nor repetitive text run long.
 */
function shortest(a: Int32Array, b: Int32Array, limit: number): { same?: Runs; steps: number } {
  const n = a.length, m = b.length;
  let steps = -(n + m);
  // furthest[k] is how far into `a` the paths on diagonal k (a's position less b's) have come.
  const widest = Math.min(n + m, Math.ceil(Math.sqrt(2 * (limit + n + m)))) + 2;
  const furthest = new Int32Array(2 * widest + 1);
  const trace: Int32Array[] = [];
  for (let d = 0; d < widest - 1; d++) {
    trace.push(furthest.slice(widest - d - 1, widest + d + 2));
    for (let k = -d; k <= d; k += 2) {
      let i = k === -d || (k !== d && furthest[widest + k - 1] < furthest[widest + k + 1]) ? furthest[widest + k + 1] : furthest[widest + k - 1] + 1;
      const from = i;
      while (i < n && i - k < m && a[i] === b[i - k]) i++;
      furthest[widest + k] = i;
      steps += 1 + i - from;
      if (i >= n && i - k >= m) return { same: back(trace, n, m), steps: Math.max(0, steps) };
    }
    if (steps > limit) break;
  }
  return { steps: Math.max(0, steps) };
}

function back(trace: Int32Array[], n: number, m: number): Runs {
  const runs: Runs = [];
  let i = n, j = m;
  for (let d = trace.length - 1; d >= 0; d--) {
    const before = (k: number) => trace[d][d + 1 + k], k = i - j;
    const prior = k === -d || (k !== d && before(k - 1) < before(k + 1)) ? k + 1 : k - 1;
    const pi = d ? before(prior) : 0, pj = d ? pi - prior : 0;
    // After the step from the prior place, equal items up to here.
    const from = d ? (prior === k + 1 ? pi : pi + 1) : 0;
    if (i > from) runs.push([from, from - k, i - from]);
    i = pi;
    j = pj;
  }
  return runs.reverse();
}
