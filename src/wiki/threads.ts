import { NS, type Comment } from "../model";
import { CS_WIKI } from "./model";

export const selectors = {
  version: NS + "/StructureDefinition/comment-edition",
  marker: NS + "/StructureDefinition/comment-marker",
  exact: NS + "/StructureDefinition/comment-quote",
  prefix: NS + "/StructureDefinition/comment-prefix",
  suffix: NS + "/StructureDefinition/comment-suffix",
};
export type Quote = { marker?: string; version: string; exact: string; prefix: string; suffix: string };
export type Decision = "thread-resolved" | "thread-reopened";
export function quoteExtensions(q: Quote) {
  return (Object.keys(selectors) as (keyof Quote)[])
    .filter((k) => q[k])
    .map((k) => ({
      url: selectors[k],
      ...(k === "version" ? { valueUri: q[k] } : { valueString: q[k] }),
    }));
}
export function quoteOf(r: any): Quote | undefined {
  const get = (k: keyof Quote) => r?.extension?.find((e: any) => e.url === selectors[k]);
  const version = get("version")?.valueUri,
    exact = get("exact")?.valueString;
  return version && exact
    ? {
        version,
        exact,
        marker: get("marker")?.valueString,
        prefix: get("prefix")?.valueString ?? "",
        suffix: get("suffix")?.valueString ?? "",
      }
    : undefined;
}
export function decisionOf(r: any): Decision | undefined {
  return r?.category
    ?.flatMap((c: any) => c.coding ?? [])
    .find((c: any) => c.system === CS_WIKI && ["thread-resolved", "thread-reopened"].includes(c.code))?.code;
}
export const replyTo = (r: any): string | undefined =>
  r?.inResponseTo?.[0]?.reference?.match(/^Communication\/([\w.-]+)$/)?.[1];

// Resolutions are messages from the person taking the action. A reply never
// rewrites another person's Communication. Sort independently of bundle order.
export function threads(comments: Comment[]) {
  const ids = new Set(comments.map((c) => c.id));
  const buckets = new Map<string, Comment[]>();
  const roots: Comment[] = [];
  for (const c of comments) {
    const parent = replyTo(c.raw);
    if (!parent || !ids.has(parent) || parent === c.id) roots.push(c);
    else {
      const list = buckets.get(parent) ?? [];
      list.push(c);
      buckets.set(parent, list);
    }
  }
  return roots.map((root) => {
    const replies = (buckets.get(root.id) ?? []).sort(
      (a, b) => Date.parse(a.created) - Date.parse(b.created) || a.id.localeCompare(b.id),
    );
    let resolved = decisionOf(root.raw) === "thread-resolved";
    for (const c of replies) {
      const action = decisionOf(c.raw);
      if (action) resolved = action === "thread-resolved";
    }
    const detached = root.raw?.category?.some((c: any) =>
      c.coding?.some((x: any) => x.system === CS_WIKI && x.code === "thread-unplaced"),
    );
    return { root, replies, resolved, detached, quote: quoteOf(root.raw) };
  });
}

// A single exact match survives surrounding edits. With duplicates, require
// context to identify a unique best match rather than guessing by position.
export function locate(text: string, q: Quote): number | undefined {
  if (!q.exact) return;
  let occurrences = 0;
  let best = -1,
    winner: number | undefined;
  for (let i = text.indexOf(q.exact); i >= 0; i = text.indexOf(q.exact, i + 1)) {
    occurrences++;
    let left = 0,
      right = 0;
    while (left < q.prefix.length && text[i - left - 1] === q.prefix[q.prefix.length - left - 1]) left++;
    while (right < q.suffix.length && text[i + q.exact.length + right] === q.suffix[right]) right++;
    const score = left + right;
    if (score > best) {
      best = score;
      winner = i;
    } else if (score === best) winner = undefined;
  }
  return occurrences > 1 && best < 4 ? undefined : winner;
}

export async function validateThread(r: any, read: (path: string) => Promise<any>, previous?: any) {
  if (previous?.partOf?.[0]?.reference?.startsWith("Composition/")) {
    // Keep source identity fixed, including imported quote URIs and states.
    const identity = (c: any) => JSON.stringify([c.partOf?.[0]?.reference, c.inResponseTo, quoteOf(c), decisionOf(c)]);
    return identity(previous) === identity(r)
      ? undefined
      : "A page comment stays on its original page, thread and passage.";
  }
  const target = r?.partOf?.[0]?.reference;
  const quote = quoteOf(r);
  const fields = r?.extension?.filter((e: any) => Object.values(selectors).includes(e.url)) ?? [];
  const action = decisionOf(r);
  if (!fields.length && !action && !(target?.startsWith("Composition/") && r.inResponseTo?.length)) return;
  if (!/^Composition\/[\w.-]{1,64}$/.test(target) || r.partOf.length !== 1 || r.status !== "completed")
    return "A page thread must name one published page.";
  if (fields.length) {
    if (
      !quote ||
      r.inResponseTo?.length ||
      action ||
      new Set(fields.map((e: any) => e.url)).size !== fields.length ||
      typeof quote.version !== "string" ||
      typeof quote.exact !== "string" ||
      !quote.version.startsWith(target + "/_history/") ||
      !/^\d+$/.test(quote.version.split("/")[3]) ||
      quote.version.split("/").length !== 4 ||
      !quote.exact.trim()
    )
      return "Use a quote and a version of the same page on a thread root.";
    const edition = await read(quote.version);
    if (!["final", "amended"].includes(edition?.status)) return "Choose a published page version.";
  } else {
    const id = replyTo(r);
    if (!id || r.inResponseTo.length !== 1) return "Reply to one thread root.";
    const root = await read("Communication/" + id);
    if (root?.partOf?.[0]?.reference !== target || root?.inResponseTo?.length)
      return "Reply to the original comment on this page.";
  }
}
