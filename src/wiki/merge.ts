// Pure helpers for co-editing (src/wiki/coedit.ts): text merges, the save leader and the
// checkpoint timing. No Yjs here, so they are easy to test (src/wiki/merge.test.ts).
import diff from "fast-diff";

/** One change to a text: replace [from, to) with `insert`. */
export interface Edit { from: number; to: number; insert: string }

/** The work one comparison may take, as the product of the lengths: fast-diff needs up to 10 ms for this much. */
const WORK = 100_000;

/** Gives each distinct token a character (never half a surrogate pair), so that fast-diff compares whole tokens. */
function alphabet() {
  const tokens: string[] = [], ids = new Map<string, number>();
  return {
    encode: (list: string[]) => list.map((t) => {
      let id = ids.get(t);
      if (id === undefined) ids.set(t, (id = tokens.push(t) - 1));
      return String.fromCharCode(id < 0xd800 ? id : id + 0x800);
    }).join(""),
    token: (c: string) => tokens[c.charCodeAt(0) < 0xd800 ? c.charCodeAt(0) : c.charCodeAt(0) - 0x800],
    full: () => tokens.length > 0xf000,
  };
}

/** Cut at phase-independent local hash peaks (or uniform runs of 24), so equal passages — even periodic ones — cut alike. */
function chunks(text: string): string[] {
  const out: string[] = [];
  let from = 0, at = 0, prev = 0, run = 0, runFrom = 0;
  let h0 = 0, h1 = 0, h2 = 0, h3 = 0, cut = 0, p1 = 0, p2 = 0;
  for (const c of text) {
    const code = c.codePointAt(0)!;
    const h = Math.imul((prev * 31 + code) ^ 0x9e3779b1, 0x85ebca6b) >>> 0;
    if (code === prev) run++;
    else {
      if (run >= 4) {
        if (runFrom > from) out.push(text.slice(from, runFrom));
        out.push(text.slice(runFrom, at)); from = at;
      }
      run = 1; runFrom = at;
    }
    at += c.length;
    if (run >= 24) {
      if (runFrom > from) { out.push(text.slice(from, runFrom)); from = runFrom; }
      out.push(text.slice(from, at)); from = at; run = 0; runFrom = at;
    } else if (p2 > from && h2 >= h0 && h2 > h1 && h2 > h3 && h2 >= h) {
      out.push(text.slice(from, p2)); from = p2;
    }
    h0 = h1; h1 = h2; h2 = h3; h3 = h;
    p2 = p1; p1 = cut; cut = at;
    prev = code;
  }
  return from < at ? [...out, text.slice(from)] : out;
}

/**
 * fast-diff in bounded time (its own grows with the square of the change, on the server's only thread).
 * A large change is compared by chunk, then within the chunks that differ while `work` lasts; a stretch
 * beyond that is replaced whole. Never splits a surrogate pair.
 */
export function textDiff(a: string, b: string, work = { left: WORK }, divide = true): diff.Diff[] {
  const shorter = Math.min(a.length, b.length);
  let start = 0, end = 0;
  while (start < shorter && a.charCodeAt(start) === b.charCodeAt(start)) start++;
  if ((a.charCodeAt(start - 1) & 0xfc00) === 0xd800) start--;
  while (end < shorter - start && a.charCodeAt(a.length - 1 - end) === b.charCodeAt(b.length - 1 - end)) end++;
  if ((a.charCodeAt(a.length - end) & 0xfc00) === 0xdc00) end--;
  const x = a.slice(start, a.length - end), y = b.slice(start, b.length - end);
  if (x.length * y.length <= work.left) {
    work.left -= x.length * y.length;
    return diff(a, b);
  }
  const out: diff.Diff[] = [[diff.EQUAL, a.slice(0, start)]];
  const { encode, token, full } = alphabet();
  const [p, q] = divide ? [encode(chunks(x)), encode(chunks(y))] : [x, y];
  if ((p.length + q.length) * 6 <= (x.length + y.length) * 5 && !full()) {
    let gone = "", added = "";
    for (const [op, s] of [...textDiff(p, q), [diff.EQUAL, ""] as diff.Diff]) {
      const text = Array.from(s, token).join("");
      if (op === diff.DELETE) gone += text;
      else if (op === diff.INSERT) added += text;
      else {
        out.push(...textDiff(gone, added, work, gone.length < x.length || added.length < y.length), [op, text]);
        gone = added = "";
      }
    }
  } else out.push([diff.DELETE, x], [diff.INSERT, y]);
  const merged: diff.Diff[] = [];
  const push = (op: diff.Diff[0], s: string) => {
    if (!s) return;
    if (merged.length && merged[merged.length - 1][0] === op) merged[merged.length - 1][1] += s;
    else merged.push([op, s]);
  };
  const common = (u: string, v: string) => {
    const m = Math.min(u.length, v.length);
    let p = 0, q = 0;
    while (p < m && u.charCodeAt(p) === v.charCodeAt(p)) p++;
    if ((u.charCodeAt(p - 1) & 0xfc00) === 0xd800) p--;
    while (q < m - p && u.charCodeAt(u.length - 1 - q) === v.charCodeAt(v.length - 1 - q)) q++;
    if ((u.charCodeAt(u.length - q) & 0xfc00) === 0xdc00) q--;
    return [p, q] as const;
  };
  // Normalize each edit run to [DELETE?, INSERT?] and shift any periodic overlap across adjacent EQUALs.
  const norm = () => {
    for (let i = 0; i < merged.length - 1; ) {
      if (merged[i][0] === diff.INSERT && merged[i + 1][0] === diff.DELETE) {
        const tmp = merged[i]; merged[i] = merged[i + 1]; merged[i + 1] = tmp;
        if (i > 0 && merged[i - 1][0] === diff.DELETE) { merged[i - 1][1] += merged[i][1]; merged.splice(i, 1); i--; continue; }
      }
      if (merged[i][0] === merged[i + 1][0]) { merged[i][1] += merged[i + 1][1]; merged.splice(i + 1, 1); continue; }
      if (merged[i][0] === diff.DELETE && merged[i + 1][0] === diff.INSERT) {
        const [p, q] = common(merged[i][1], merged[i + 1][1]);
        if (p + q > 0) {
          const d = merged[i][1], ins = merged[i + 1][1];
          const rep: diff.Diff[] = [
            [diff.EQUAL, d.slice(0, p)],
            [diff.DELETE, d.slice(p, d.length - q)],
            [diff.INSERT, ins.slice(p, ins.length - q)],
            [diff.EQUAL, d.slice(d.length - q)],
          ].filter(([, t]) => t) as diff.Diff[];
          merged.splice(i, 2, ...rep);
          i = Math.max(0, i - 1);
          continue;
        }
      }
      i++;
    }
  };
  for (const [op, s] of [...out, [diff.EQUAL, a.slice(a.length - end)] as diff.Diff]) push(op, s);
  for (let changed = true; changed; ) {
    norm();
    changed = false;
    for (let i = 0; i < merged.length; i++) {
      if (merged[i][0] !== diff.EQUAL) continue;
      let l = i; while (l > 0 && merged[l - 1][0] !== diff.EQUAL) l--;
      let r = i + 1; while (r < merged.length && merged[r][0] !== diff.EQUAL) r++;
      if (l === i || r === i + 1) continue;
      let dL = "", iL = "", dR = "", iR = "";
      for (let k = l; k < i; k++) if (merged[k][0] === diff.DELETE) dL += merged[k][1]; else iL += merged[k][1];
      for (let k = i + 1; k < r; k++) if (merged[k][0] === diff.DELETE) dR += merged[k][1]; else iR += merged[k][1];
      const eq = merged[i][1];
      for (const [o1, s1, s2, remL, remR] of [
        [diff.DELETE, dL, iR, [diff.INSERT, iL], [diff.DELETE, dR]],
        [diff.INSERT, iL, dR, [diff.DELETE, dL], [diff.INSERT, iR]],
      ] as [diff.Diff[0], string, string, diff.Diff, diff.Diff][]) {
        if (!s1 || !s2) continue;
        const max = Math.min(s1.length, s2.length, eq.length);
        const head = eq.slice(0, Math.min(8, max));
        let k = 0;
        for (let pos = s1.length, tries = 0; tries < 6 && (pos = s1.lastIndexOf(head, pos - 1)) >= Math.max(0, s1.length - max); tries++) {
          const cand = s1.length - pos;
          if (s1.slice(pos) + eq === eq + s2.slice(0, cand)) { k = cand; break; }
        }
        if (!k) continue;
        const x = s1.slice(s1.length - k);
        const rep: diff.Diff[] = [
          [o1, s1.slice(0, -k)],
          remL,
          [diff.EQUAL, x + eq],
          [-o1 as diff.Diff[0], s2.slice(k)],
          remR,
        ].filter(([, t]) => t) as diff.Diff[];
        merged.splice(l, r - l, ...rep);
        changed = true;
        break;
      }
      if (changed) break;
    }
  }
  return merged;
}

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
  const oursDiff = textDiff(base, ours);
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
  const changes = changesIn(textDiff(base, theirs));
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
export const keepsChanges = (base: string, later: string, now: string) => keeps(base, textDiff(base, later), textDiff(later, now));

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

const CJK = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]/u;
const LETTER = /^[\p{L}\p{N}_]/u;
const SPACED = (s: string) => LETTER.test(s) && !CJK.test(s);
const WORD_CHAR = "(?![\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Thai}])[\\p{L}\\p{N}_]";
const TOKEN = new RegExp(
  `[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Thai}]\\p{M}*|${WORD_CHAR}(?:${WORD_CHAR}|\\p{M})*|\\s|\\p{Extended_Pictographic}(?:\\u200D\\p{Extended_Pictographic}|\\uFE0F|\\p{Emoji_Modifier})*|[^\\s]`,
  "gu",
);

/**
 * Merge two copies of one live document that both descend from `base`, where nobody can say which typing
 * they already shared: what both hold was typed once (merge3 from `base` would repeat it), what only one
 * of them holds stays, unless it is from `base` and the other removed it. Compares whole words.
 */
export function mergeCopies(base: string, a: string, b: string): string {
  const ab = textDiff(a, b);
  if (keeps(base, textDiff(base, a), ab)) return b;
  if (keeps(base, textDiff(base, b), ab.map(([op, text]): diff.Diff => [-op as diff.Diff[0], text]))) return a;
  const { encode, token, full } = alphabet();
  // Whole Unicode words/graphemes (splitting CJK/Kana/Thai per char and punctuation like '.'/':').
  const [x, y, z] = [base, a, b].map((text) => encode(text.match(TOKEN) ?? []));
  if (full()) return merge3(base, a, b);
  // Which base word each word is (-1: none), and where each base word now is (-1: gone).
  const fromBase = (text: string) => {
    const is = new Int32Array(text.length).fill(-1), at = new Int32Array(x.length).fill(-1);
    let i = 0, p = 0;
    for (const [op, s] of textDiff(x, text)) {
      if (op === diff.EQUAL) for (let k = 0; k < s.length; k++) { is[i + k] = p + k; at[p + k] = i + k; }
      if (op !== diff.DELETE) i += s.length;
      if (op !== diff.INSERT) p += s.length;
    }
    return { is, at };
  };
  const inA = fromBase(y), inB = fromBase(z), parts: diff.Diff[] = [], work = { left: WORK };
  // Large copies are compared between the base words that both still have.
  let i = 0, j = 0;
  if (y.length * z.length > WORK) for (let p = 0; p < x.length; p++) {
    const m = inA.at[p], n = inB.at[p];
    if (m < 0 || n < 0) continue;
    parts.push(...textDiff(y.slice(i, m), z.slice(j, n), work), [diff.EQUAL, x[p]]);
    i = m + 1;
    j = n + 1;
  }
  parts.push(...textDiff(y.slice(i), z.slice(j), work));
  let out = "", last = "", side = 0, gap = false, lastBase = -1;
  i = j = 0;
  for (let idx = 0; idx < parts.length; idx++) {
    const [op, s] = parts[idx];
    // When both copies independently edited the same long single token (e.g. a space-free run), 3-way merge its characters.
    const next = parts[idx + 1];
    if (op === diff.DELETE && next?.[0] === diff.INSERT && s.length === 1 && next[1].length === 1 && inA.is[i] < 0 && inB.is[j] < 0) {
      const p = lastBase + 1;
      if (p < x.length && inA.at[p] < 0 && inB.at[p] < 0 && token(x[p]).length > 48 && token(s).length > 48 && token(next[1]).length > 48) {
        const bTok = token(x[p]), aTok = token(s), cTok = token(next[1]);
        const ea = changesIn(textDiff(bTok, aTok)), eb = changesIn(textDiff(bTok, cTok));
        const clash = ea.some((u) => eb.some((v) => (u.from < v.to && v.from < u.to) || (u.from === u.to && v.from === v.to && u.from === v.from)));
        if (!clash) {
          const merged = merge3(bTok, aTok, cTok);
          if (gap && SPACED(last) && SPACED(merged)) out += " ";
          out += last = merged;
          side = 0;
          gap = false;
          lastBase = p;
          i += 1;
          j += 1;
          idx++;
          continue;
        }
      }
    }
    for (let k = 0; k < s.length; k++) {
      if (op === diff.EQUAL && inA.is[i + k] >= 0) lastBase = inA.is[i + k];
      const p = op === diff.DELETE ? inA.is[i + k] : op === diff.INSERT ? inB.is[j + k] : -1;
      if (p < 0 || (op === diff.DELETE ? inB : inA).at[p] >= 0) {
        const word = token(s[k]);
        // Space-delimited words that only the merge brought together stay separate words.
        if ((gap || side * op < 0) && SPACED(last) && SPACED(word)) out += " ";
        out += last = word;
        side = op;
        gap = false;
      } else if (/^\s/.test(token(s[k]))) gap = true;
    }
    if (op !== diff.INSERT) i += s.length;
    if (op !== diff.DELETE) j += s.length;
  }
  return out;
}

/** Which entries stay when one list becomes another: pairs of [index before, index after]. */
export function keptEntries(was: string[], now: string[]): [number, number][] {
  const { encode, full } = alphabet();
  const x = encode(was), y = encode(now), kept: [number, number][] = [];
  if (full()) return kept;
  let i = 0, j = 0;
  for (const [op, s] of textDiff(x, y)) {
    if (op === diff.EQUAL) for (let k = 0; k < s.length; k++) kept.push([i + k, j + k]);
    if (op !== diff.INSERT) i += s.length;
    if (op !== diff.DELETE) j += s.length;
  }
  return kept;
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
const sameOrder = (xs: string[], ys: string[]) => {
  const other = shared(ys, xs);
  return shared(xs, ys).every((k, i) => k === other[i]);
};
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
 * order with the answers that `second` reordered moved too; in a scalar field that both changed, `second` wins.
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
  // Where each answer is in each list; the nth of several equal ones is matched with the nth elsewhere.
  const [inB, inF, inS] = [b, f, s].map((keys) => {
    const seen = new Map<string, number>();
    return new Map(keys.map((k, i) => {
      const n = seen.get(k) ?? 0;
      seen.set(k, n + 1);
      return [n ? n + k : k, i];
    }));
  });
  // Answers from `b` stay if both sides have them. Where the sides disagree about the order of a pair,
  // one still has it as in `b`: the other moved it.
  const merged: string[] = [], slots: number[] = [], moved: [string, number, number, number][] = [];
  for (const [k, i] of inF) {
    const was = inB.get(k), other = inS.get(k);
    if (was !== undefined && other === undefined) continue;
    if (was !== undefined) { slots.push(merged.length); moved.push([k, was, i, other!]); }
    merged.push(k);
  }
  moved.sort((x, y) => (x[2] < y[2]) === (x[3] < y[3]) ? x[2] - y[2] : y[1] - x[1]);
  slots.forEach((at, i) => { merged[at] = moved[i][0]; });
  for (const k of inS.keys()) if (!inB.has(k) && !inF.has(k)) merged.push(k);
  return JSON.parse(`[${merged.map((k) => k.slice(k.indexOf("{")))}]`);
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
