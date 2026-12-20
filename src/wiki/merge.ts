// Pure helpers for co-editing (src/wiki/coedit.ts): text merges, the save leader and the
// checkpoint timing. No Yjs here, so they are easy to test (src/wiki/merge.test.ts).
import diff from "fast-diff";

/** One change to a text: replace [from, to) with `insert`. */
export interface Edit { from: number; to: number; insert: string }

/**
 * A 3-way merge as edits to `ours`: what `theirs` changed relative to `base`, moved onto `ours`
 * (which may have changed `base` too). Text both deleted stays deleted; text `ours` inserted
 * inside a range `theirs` deleted is kept; where both inserted at the same place, ours comes
 * first. Identical changes to the same range are shared. The edits are sorted for applying from the end (see applyEdits).
 */
export function threeWay(base: string, ours: string, theirs: string): Edit[] {
  if (theirs === base) return [];
  // Where each base character is in ours (-1: ours deleted it), and where the gap before it is.
  const at = new Int32Array(base.length).fill(-1);
  const gap = new Int32Array(base.length + 1);
  let b = 0, o = 0;
  const oursDiff = diff(base, ours);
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
  const localRight = new Map<number, string>();
  const changes = changesIn(diff(base, theirs));
  const insertions = new Set<string>();
  for (const edit of local.values()) {
    if (edit.from === edit.to) {
      insertions.add(insertionKey(base, edit));
      const r = normRight(base, edit);
      localRight.set(r.from, r.insert);
    }
  }
  // Onto ours: delete the characters of each changed range that ours still has, insert at its start.
  const out: (Edit & { k: number })[] = [];
  changes.forEach((c, k) => {
    const existing = local.get(c.from);
    if (existing && existing.to === c.to && existing.insert === c.insert) return;
    if (c.from === c.to && insertions.has(insertionKey(base,c))) return;
    if (c.from === c.to) {
      const rc = normRight(base, c);
      const re = localRight.get(rc.from);
      if (re !== undefined) {
        if (re.startsWith(rc.insert) || re.endsWith(rc.insert)) return;
        if (rc.insert.startsWith(re)) {
          out.push({ from: gap[rc.from], to: gap[rc.from], insert: rc.insert.slice(re.length), k });
          return;
        }
      }
    }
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

function normRight(base: string, edit: Edit): { from: number; insert: string } {
  let pos = edit.from;
  let s = edit.insert;
  while (pos < base.length && s.length > 0 && base[pos] === s[0]) {
    pos++;
    s = s.slice(1) + s[0];
  }
  return { from: pos, insert: s };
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

/** Merge `theirs` into `ours` (both changed from `base`): the merged text. */
export const merge3 = (base: string, ours: string, theirs: string) => applyEdits(ours, threeWay(base, ours, theirs));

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
