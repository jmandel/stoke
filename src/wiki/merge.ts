// Pure helpers for co-editing (src/wiki/coedit.ts): text merges, the save leader and the
// checkpoint timing. No Yjs here, so they are easy to test (src/wiki/merge.test.ts).
import diff from "fast-diff";
import { boundedDiff } from "./boundedDiff";

/** One change to a text: replace [from, to) with `insert`. */
export interface Edit { from: number; to: number; insert: string }

/**
 * A 3-way merge as edits to `ours`: what `theirs` changed relative to `base`, moved onto `ours`
 * (which may have changed `base` too). Text both deleted stays deleted; text `ours` inserted
 * inside a range `theirs` deleted is kept; where both inserted at the same place, ours comes
 * first. Only identical changes to the same range are shared: one insert containing the other says
 * nothing about common authorship, so callers that know a closer ancestor must pass it as `base`.
 * The edits are sorted for applying from the end (see applyEdits).
 */
export function threeWay(base: string, ours: string, theirs: string): Edit[] {
  if (theirs === base) return [];
  // Where each base character is in ours (-1: ours deleted it), and where the gap before it is.
  const at = new Int32Array(base.length).fill(-1);
  const gap = new Int32Array(base.length + 1);
  let b = 0, o = 0;
  const oursDiff = boundedDiff(base, ours);
  for (const [op, s] of oursDiff) {
    if (op === diff.INSERT) { o += s.length; continue; }
    for (let k = 0; k < s.length; k++, b++) {
      gap[b] = o;
      if (op === diff.EQUAL) at[b] = o++;
    }
  }
  gap[base.length] = o;
  // Both copies may already contain a broadcast change newer than the
  // durable checkpoint. Replaying it would duplicate text and whole rows.
  const local = new Map(changesIn(oursDiff).map(edit => [edit.from, edit]));
  const changes = changesIn(boundedDiff(base, theirs));
  const insertions = new Set<string>();
  for (const edit of local.values()) {
    if (edit.from === edit.to) insertions.add(insertionKey(base, edit));
  }
  // Onto ours: delete the characters of each changed range that ours still has, insert at its start.
  const out: (Edit & { k: number })[] = [];
  changes.forEach((c, k) => {
    const existing = local.get(c.from);
    if (existing && existing.to === c.to && existing.insert === c.insert) return;
    if (c.from === c.to && insertions.has(insertionKey(base,c))) return;
    let run: Edit | undefined;
    for (let i = c.from; i < c.to; i++) {
      if (at[i] < 0) { run = undefined; continue; }
      if (run && run.to === at[i]) run.to++;
      else out.push((run = { from: at[i], to: at[i] + 1, insert: "", k } as Edit & { k: number }));
    }
    if (c.insert) out.push({ from: gap[c.from], to: gap[c.from], insert: c.insert, k });
  });
  // From the end; at one position deletes first, and later changes before earlier ones, so that
  // applying them one by one leaves inserts in base order.
  return out.sort((x, y) => y.from - x.from || (y.to - y.from) - (x.to - x.from) || y.k - x.k).map(({ from, to, insert }) => ({ from, to, insert }));
}

// A row insertion can be aligned on either side of the identical " |\n"
// ending of its neighbors. Compare the leftmost equivalent representation,
// without moving the actual edit or changing the shared text offsets.
function insertionKey(base:string, edit:Edit) {
  const s = edit.insert;
  let pos = edit.from, start = 0;
  while (pos > 0 && base[pos-1] === s[(start || s.length)-1]) {
    pos--;
    start = (start || s.length)-1;
  }
  return pos + ":" + s.slice(start) + s.slice(0,start);
}

function changesIn(parts: ReturnType<typeof diff>): Edit[] {
  const changes: Edit[] = [];
  let pos = 0;
  for (const [op, s] of parts) {
    if (op === diff.EQUAL) { pos += s.length; continue; }
    let edit = changes.at(-1);
    if (!edit || edit.to !== pos) {
      edit = { from: pos, to: pos, insert: "" };
      changes.push(edit);
    }
    if (op === diff.DELETE) { edit.to += s.length; pos += s.length; }
    else edit.insert += s;
  }
  return changes;
}

/** Apply edits sorted as threeWay returns them. */
export function applyEdits(text: string, edits: Edit[]): string {
  for (const e of edits) text = text.slice(0, e.from) + e.insert + text.slice(e.to);
  return text;
}

/** Whether `now` still has every change that `later` made to `base`, so it can replace `later` without losing one. */
export const keepsChanges = (base: string, later: string, now: string) => keeps(base, boundedDiff(base, later), boundedDiff(later, now));

function keeps(base: string, made: diff.Diff[], after: diff.Diff[]): boolean {
  const since = changesIn(after);
  let shift = 0;
  return changesIn(made).every((c) => {
    const from = c.from + shift, to = from + c.insert.length;
    shift += c.insert.length - (c.to - c.from);
    const removed = base.slice(c.from, c.to);
    return !since.some((s) =>
      (s.to > s.from && s.from < to && s.to > from) || // some of its text is gone
      (removed && s.from <= to && s.to >= from && s.insert.includes(removed))); // or what it removed is back
  });
}

/**
 * Merge two copies of one live document that both descend from `base`, where nobody can say which typing
 * they already shared: what both hold was typed once (merge3 from `base` would repeat it), what only one
 * of them holds stays, unless it is from `base` and the other removed it. Compares whole words.
 */
export function mergeCopies(base: string, a: string, b: string): string {
  const ab = boundedDiff(a, b);
  if (keeps(base, boundedDiff(base, a), ab)) return b;
  if (keeps(base, boundedDiff(base, b), ab.map(([op, text]): diff.Diff => [-op as diff.Diff[0], text]))) return a;
  const ids = new Map<string, number>(), words: string[] = [];
  // One character per distinct word or space, past the surrogates if need be, so fast-diff compares words.
  // Whole code points: halves of two emoji must not be merged into one broken character.
  const encode = (text: string) => (text.match(/\w+|\s|[^\w\s]/gu) ?? []).map((w) => {
    let id = ids.get(w);
    if (id === undefined) { ids.set(w, (id = words.length)); words.push(w); }
    return String.fromCharCode(id < 0xd800 ? id : id + 0x800);
  }).join("");
  const word = (c: string) => words[c.charCodeAt(0) < 0xd800 ? c.charCodeAt(0) : c.charCodeAt(0) - 0x800];
  const eol = encode("\n");
  const [x, y, z] = [base, a, b].map(encode);
  if (words.length > 0xf000) return merge3(base, a, b);
  // Which base word each word is (-1: none), and which base words are still there.
  const fromBase = (text: string) => {
    const is = new Int32Array(text.length).fill(-1), kept = new Uint8Array(x.length);
    let at = 0, p = 0;
    for (const [op, s] of boundedDiff(x, text, eol)) {
      if (op === diff.EQUAL) for (let k = 0; k < s.length; k++) { is[at + k] = p + k; kept[p + k] = 1; }
      if (op !== diff.DELETE) at += s.length;
      if (op !== diff.INSERT) p += s.length;
    }
    return { is, kept };
  };
  const inA = fromBase(y), inB = fromBase(z);
  let out = "", i = 0, j = 0;
  for (const [op, s] of boundedDiff(y, z, eol)) {
    for (let k = 0; k < s.length; k++) {
      const p = op === diff.DELETE ? inA.is[i + k] : op === diff.INSERT ? inB.is[j + k] : -1;
      if (p < 0 || (op === diff.DELETE ? inB : inA).kept[p]) out += word(s[k]);
    }
    if (op !== diff.INSERT) i += s.length;
    if (op !== diff.DELETE) j += s.length;
  }
  return out;
}

/** How often each answer is in a list, by its key. */
const tally = (keys: string[]) => {
  const out = new Map<string, number>();
  for (const k of keys) out.set(k, (out.get(k) ?? 0) + 1);
  return out;
};

/** The keys of `xs` that `ys` has too, as often as it has them, in the order of `xs`. */
const shared = (xs: string[], ys: string[]) => {
  const left = tally(ys);
  return xs.filter((k) => {
    const n = left.get(k) ?? 0;
    left.set(k, n - 1);
    return n > 0;
  });
};
/** Whether two lists have the answers they share in the same order. */
const sameOrder = (xs: string[], ys: string[]) => JSON.stringify(shared(xs, ys)) === JSON.stringify(shared(ys, xs));
const keysOf = (xs: any[]) => xs.map((x) => JSON.stringify(x));

/** The same as `keepsChanges` for one typed field's answers. Their order counts if `later` changed it. */
export function keepsAnswers(base: any[], later: any[], now: any[]): boolean {
  const was = keysOf(base), is = keysOf(later), has = keysOf(now);
  const b = tally(was), l = tally(is), n = tally(has);
  return [...new Set([...was, ...is])].every((k) => {
    const x = b.get(k) ?? 0, y = l.get(k) ?? 0, z = n.get(k) ?? 0;
    return y === x || (y > x ? z >= y : z <= y);
  }) && (sameOrder(was, is) || sameOrder(is, has));
}

/** Merge `theirs` into `ours` (both changed from `base`): the merged text. */
export const merge3 = (base: string, ours: string, theirs: string) => applyEdits(ours, threeWay(base, ours, theirs));

/**
 * 3-way merge of one typed field's answers (a FHIR answer[]), shared by the browser, the live room
 * and server persistence. A repeating field keeps both sides' additions and removals, in `first`'s
 * order unless only `second` reordered the answers; in a scalar field that both changed, `second` wins.
 *
 * `repeats` comes from the form. Without it, several answers on any side, or two first answers to
 * an empty field, are taken as repeating (a boolean never is).
 */
export function mergeAnswers(base: any[], first: any[], second: any[], repeats?: boolean): any[] {
  const b = keysOf(base), f = keysOf(first), s = keysOf(second);
  const same = (x: string[], y: string[]) => x.length === y.length && x.every((k, i) => k === y[i]);
  const scalar = (xs: any[]) => structuredClone(repeats === false ? xs.slice(-1) : xs);
  if (same(s, b) || same(s, f)) return scalar(first);
  if (same(f, b)) return scalar(second);
  const many = repeats ?? (
    Math.max(b.length, f.length, s.length) > 1 ||
    (!b.length && ![...first, ...second].some((x) => typeof x?.valueBoolean === "boolean"))
  );
  if (!many) return scalar(second);
  const count = (xs: string[], k: string) => xs.reduce((n, x) => n + (x === k ? 1 : 0), 0);
  const left = new Map<string, number>();
  for (const k of new Set([...f, ...s])) {
    const n = count(b, k), df = count(f, k) - n, ds = count(s, k) - n;
    // The same addition (or removal) on both sides is one change; opposite ones add up.
    left.set(k, n + (df >= 0 && ds >= 0 ? Math.max(df, ds) : df <= 0 && ds <= 0 ? Math.min(df, ds) : df + ds));
  }
  const out: any[] = [];
  const add = (xs: any[], ks: string[]) => ks.forEach((k, i) => {
    const n = left.get(k)!;
    if (n > 0) { left.set(k, n - 1); out.push(structuredClone(xs[i])); }
  });
  const reordered = sameOrder(b, f) && !sameOrder(b, s);
  if (reordered) add(second, s);
  add(first, f);
  if (!reordered) add(second, s);
  return out;
}

/** Who saves: the editor with the lowest session id (every editor computes the same answer). */
export function leaderOf(sessions: Iterable<string>): string | undefined {
  let min: string | undefined;
  for (const s of sessions) if (min === undefined || s < min) min = s;
  return min;
}

/** Save after this long without a change… */
export const IDLE_MS = 1_500;
/** …and at least this often while typing goes on… */
export const MAX_MS = 10_000;
/**
 * …but not again within this long of the page's last save (anyone's): each save is a new version of a
 * whole page, with its Provenance and full-text indexing, and several people pausing in turn would
 * otherwise save a busy page every second or two. The text is never only in the save: the session
 * holds it, and each editor keeps an unsaved copy in localStorage.
 */
export const MIN_GAP_MS = 5_000;

/**
 * Whether the leader should save now: something unsaved, nothing being saved, MIN_GAP_MS since the
 * last save, and either a pause of IDLE_MS since the last change or MAX_MS since the first unsaved one.
 */
export function checkpointDue(s: { dirty: boolean; saving: boolean; lastChange: number; dirtySince: number; lastSave?: number }, now: number): boolean {
  if (!s.dirty || s.saving) return false;
  if (s.lastSave && now - s.lastSave < MIN_GAP_MS) return false;
  return now - s.lastChange >= IDLE_MS || now - s.dirtySince >= MAX_MS;
}
