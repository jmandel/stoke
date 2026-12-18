import { createHash, randomUUID } from "node:crypto";
export type Observation = { key: string; names: string[]; handles: string[]; contexts: string[] };
export function sourceKey(system: string, key: string) {
  if (!system?.trim() || !key?.trim()) throw Error("Missing source identity");
  return JSON.stringify([system, key]);
}

// Review material is private. The only result an importer consumes is a
// source identity -> Practitioner id. Never use it for login or authority.

import { importIdentity } from "./importIdentity";
export type Target = { id: string; name: string; contexts?: string[] };
export type Candidate = { id: string; name: string; signals: string[] };
export type Decision = {
  key: string;
  action: "link" | "reject" | "hold" | "reopen" | "new";
  target?: string;
  targetName?: string;
  version: string;
  reviewer: string;
  reason: string;
};
export type Recorded = Decision & {
  at: string;
  sourceStamp: string;
  targetStamp?: string;
  optionsStamp: string;
  previous: string | null;
};
export type Review = {
  source: Observation;
  candidates: Candidate[];
  version: string;
  status: "open" | "changed" | "held" | "linked" | "new";
  target?: string;
};
const sha = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const normalize = (s: string) => s.normalize("NFKC").trim().toLowerCase().replace(/\s+/g, " ");
const words = (s: string) =>
  normalize(s)
    .normalize("NFKD")
    .replace(/\p{Mark}/gu, "")
    .match(/[\p{Letter}\p{Number}]+/gu) ?? [];
export function isRosterSource(key: string) {
  const [system] = JSON.parse(key);
  return (
    system === "hl7.org/leadership" ||
    system === "hl7.org/board" ||
    system.startsWith("hl7.org/directory/") ||
    system === "whova.com/jid"
  );
}

const CREDENTIAL_RE =
  /^(?:md|phd|fhl7|mba|mph|msc|ms|rn|jd|do|dds|pharmd|facmi|fhimss|pmp|cissp|cphims|famia|bsn|msn|dnp|mbbs|frcp|fache)$/;
const HONORIFIC_RE = /^(?:dr\.?|prof\.?|mr\.?|ms\.?|mrs\.?)\s+/i;
const ORG_STOP_WORDS = new Set([
  "inc",
  "llc",
  "ltd",
  "corp",
  "corporation",
  "company",
  "co",
  "the",
  "of",
  "and",
  "for",
  "health",
  "healthcare",
  "systems",
  "solutions",
  "services",
  "group",
  "international",
  "usa",
  "us",
  "technologies",
  "technology",
  "medical",
  "center",
  "hospital",
  "university",
]);

export function stripNameDecorations(name: string): string {
  const cleaned = normalize(name)
    .replace(/\([^)]*\)/g, " ")
    .replace(HONORIFIC_RE, "")
    .split(",")[0]!;
  const tokens = words(cleaned.replace(/[’']/gu, ""));
  while (tokens.length > 2 && CREDENTIAL_RE.test(tokens.at(-1)!)) tokens.pop();
  return tokens.join(" ");
}

type PreparedContext = { norm: string; tokens: Set<string> };

function orgTokens(norm: string): Set<string> {
  const folded = norm.normalize("NFKD").replace(/\p{Mark}/gu, "");
  return new Set((folded.match(/[a-z0-9]{2,}/g) ?? []).filter((w) => !ORG_STOP_WORDS.has(w)));
}

function prepareContexts(contexts?: readonly string[]): PreparedContext[] {
  if (!contexts?.length) return [];
  const out: PreparedContext[] = [];
  for (const raw of contexts) {
    const norm = normalize(raw);
    if (!norm) continue;
    out.push({ norm, tokens: orgTokens(norm) });
  }
  return out;
}

function hasPreparedSharedAffiliation(
  source: readonly PreparedContext[],
  target?: readonly PreparedContext[],
): boolean {
  if (!source.length || !target?.length) return false;
  for (const a of source) {
    for (const b of target) {
      if (a.norm === b.norm || (a.norm.length >= 4 && b.norm.includes(a.norm)) || (b.norm.length >= 4 && a.norm.includes(b.norm))) {
        return true;
      }
      for (const w of a.tokens) if (b.tokens.has(w)) return true;
    }
  }
  return false;
}

export function hasSharedAffiliation(sourceContexts: readonly string[], targetContexts?: readonly string[]): boolean {
  if (!sourceContexts.length || !targetContexts?.length) return false;
  return hasPreparedSharedAffiliation(prepareContexts(sourceContexts), prepareContexts(targetContexts));
}

// Only for comparing display variants of an already reviewed contact.
// This must never select a destination or resolve a new source key.
export function sameRosterName(a: string, b: string) {
  if (normalize(a) === normalize(b)) return true;
  const parts = (name: string) => stripNameDecorations(name).split(" ").filter(Boolean);
  const left = parts(a), right = parts(b);
  if (left.length < 2 || right.length < 2 || left[0] !== right[0] || left.at(-1) !== right.at(-1)) return false;
  const x = left.slice(1,-1), y = right.slice(1,-1);
  if (!x.length || !y.length) return [...x, ...y].every(t => t.length === 1);
  return x.length === y.length && x.every((t,i) => t === y[i]);
}

function bucket(s: string) {
  const parts = words(s);
  if (parts.length < 2) return "";
  return parts[0]![0] + " " + parts.at(-1);
}
const stamp = (s: Observation) =>
  sha([s.key, ...[s.names, s.handles].map((a) => [...new Set(a.map(normalize))].sort())]);
const targetStamp = (t: Target) => sha([t.id, normalize(t.name)]);
const optionsStamp = (rows: Candidate[]) => sha(rows.map(targetStamp).sort());
const mask = importIdentity(true);
const placeholder = (n: string) => /^(unknown|anonymous|former user|deleted user)$/.test(normalize(n));

export function matcher(targets: Target[]) {
  const exact = new Map<string, Target[]>(),
    stripped = new Map<string, Target[]>(),
    short = new Map<string, Target[]>(),
    ids = new Map<string, Target>(),
    targetContexts = new Map<string, PreparedContext[]>(),
    targetFirstWord = new Map<string, string | undefined>(),
    targetCleanFirstWord = new Map<string, string | undefined>();
  function add(map: Map<string, Target[]>, k: string, t: Target) {
    if (k) {
      let list = map.get(k);
      if (!list) map.set(k, (list = []));
      list.push(t);
    }
  }
  for (const t of targets) {
    if (!/^[a-zA-Z0-9.-]{1,64}$/.test(t.id) || !t.name?.trim() || ids.has(t.id))
      throw Error("Invalid or duplicate destination");
    ids.set(t.id, t);
    if (t.contexts?.length) targetContexts.set(t.id, prepareContexts(t.contexts));
    // Never propose service identities or simulated users.
    if (/^(?:u-|sim-|jira-unknown$)/.test(t.id)) continue;
    add(exact, normalize(t.name), t);
    const cleanTarget = stripNameDecorations(t.name);
    targetFirstWord.set(t.id, words(t.name)[0]);
    targetCleanFirstWord.set(t.id, cleanTarget ? words(cleanTarget)[0] : undefined);
    add(stripped, cleanTarget, t);
    add(short, bucket(t.name), t);
    if (cleanTarget && bucket(cleanTarget) !== bucket(t.name)) add(short, bucket(cleanTarget), t);
  }
  function suggestions(source: Observation) {
    const map = new Map<string, Candidate>();
    const add = (t: Target, signal: string) => {
      const row = map.get(t.id) ?? { id: t.id, name: t.name, signals: [] as string[] };
      if (!row.signals.includes(signal)) row.signals.push(signal);
      map.set(t.id, row);
    };
    for (const n of source.names) {
      const name = normalize(n);
      if (!name || placeholder(name)) continue;
      for (const t of exact.get(name) ?? []) add(t, "same display name");
      const clean = stripNameDecorations(n);
      const cleanFirst = clean ? words(clean)[0] : undefined;
      if (clean) {
        for (const t of stripped.get(clean) ?? []) {
          if (!map.has(t.id)) add(t, "same normalized name");
        }
      }
      // Treat credentials, honorifics, parentheticals and middle names as weak evidence only.
      const variants = new Set([
        name,
        clean,
        name.split(",")[0]!,
        name.replace(/ (md|phd|fhl7|mba|mph|msc|rn|jd)\b.*/, ""),
      ]);
      for (const variant of variants) {
        if (!variant) continue;
        const variantFirst = words(variant)[0];
        for (const t of short.get(bucket(variant)) ?? []) {
          if (!map.has(t.id)) {
            const firstMatch =
              variantFirst === targetFirstWord.get(t.id) ||
              (cleanFirst !== undefined && cleanFirst === targetCleanFirstWord.get(t.id));
            add(t, firstMatch ? "given and family" : "initial and family");
          }
        }
      }
    }
    for (const handle of source.handles) {
      const slug = mask
        .label(handle)
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 50)
        .replace(/-+$/, "");
      for (const prefix of ["cf-", "jira-"]) {
        const t = ids.get(prefix + slug);
        if (t && t.id !== "jira-unknown") add(t, "legacy handle");
      }
    }
    if (map.size > 0 && source.contexts.length > 0) {
      const sourceCtx = prepareContexts(source.contexts);
      if (sourceCtx.length > 0) {
        for (const row of map.values()) {
          if (hasPreparedSharedAffiliation(sourceCtx, targetContexts.get(row.id))) {
            if (!row.signals.includes("shared affiliation")) row.signals.push("shared affiliation");
          }
        }
      }
    }
    return [...map.values()].sort((a, b) => b.signals.length - a.signals.length || a.id.localeCompare(b.id));
  }
  function review(source: Observation, events: Recorded[]): Review {
    let status: Review["status"] = "open",
      target: string | undefined;
    const sourceStamp = stamp(source);
    let candidates = suggestions(source);
    let previous: string | null = null;
    for (const event of events) {
      if (event.key !== source.key || event.previous !== previous) throw Error("Broken decision history");
      previous = sha(event);
      const t = event.target && ids.get(event.target);
      if (event.action === "reject") {
        if (event.sourceStamp === sourceStamp && t && targetStamp(t) === event.targetStamp)
          candidates = candidates.filter((c) => c.id !== event.target);
        continue;
      }
      target = undefined;
      if (event.action === "reopen") {
        status = "open";
        candidates = suggestions(source);
        continue;
      }
      // A person's term, unit and employment can change without changing
      // their contact ID. A new export may also spell their name differently.
      const roster = (event.action === "link" || event.action === "new") &&
        !!event.targetName && !source.handles.length && isRosterSource(source.key);
      const sameSource = roster && source.names.length > 0 &&
        source.names.every(n => sameRosterName(n, event.targetName!));
      if (sourceStamp !== event.sourceStamp && !sameSource) {
        status = "changed";
        continue;
      }
      if (event.action === "hold") {
        status = optionsStamp(candidates) === event.optionsStamp ? "held" : "changed";
      } else if (event.action === "link" || event.action === "new") {
        const changed = t && targetStamp(t) !== event.targetStamp &&
          !(roster && sameRosterName(t.name, event.targetName!));
        if (changed || (event.action === "link" && !t)) {
          status = "changed";
          continue;
        }
        status = event.action === "link" ? "linked" : "new";
        target = event.target;
      } else throw Error("Unknown decision");
    }
    const version = sha([sourceStamp, optionsStamp(candidates), previous, status]);
    return { source, status, target, candidates, version };
  }
  function decide(source: Observation, events: Recorded[], d: Decision): Recorded {
    const current = review(source, events);
    if (d.key !== source.key || current.version !== d.version) throw Error("Stale review");
    if (!d.reviewer?.trim() || !d.reason?.trim()) throw Error("Review requires attribution and rationale");
    if (!["reject", "link", "hold", "reopen", "new"].includes(d.action)) throw Error("Invalid decision");
    if (current.target && d.action !== "reopen") throw Error("Reopen before changing a binding");
    let dest: Target | undefined;
    if (d.action === "link" || d.action === "reject") {
      dest = current.candidates.find((c) => c.id === d.target);
      if (!dest && d.action === "link" && d.target && d.targetName) {
        const explicit = ids.get(d.target);
        if (explicit && !/^(?:u-|sim-|jira-unknown$)/.test(explicit.id) && explicit.name === d.targetName)
          dest = explicit;
      }
      if (!dest || (d.targetName && dest.name !== d.targetName))
        throw Error("Review a current candidate or supply the checked target name");
    } else if (d.target) throw Error("Unexpected target");
    if (d.action === "new") {
      if (
        source.names.length !== 1 ||
        !source.names[0].trim() ||
        placeholder(source.names[0]) ||
        mask.masked(source.names[0])
      )
        throw Error("Review person name before creating");
      dest = { id: "p-" + randomUUID(), name: source.names[0] };
    }
    return {
      key: d.key,
      action: d.action,
      target: dest?.id,
      targetName: dest?.name,
      version: d.version,
      reviewer: d.reviewer,
      reason: d.reason,
      at: new Date().toISOString(),
      sourceStamp: stamp(source),
      targetStamp: dest && targetStamp(dest),
      optionsStamp: optionsStamp(current.candidates),
      previous: events.length ? sha(events.at(-1)) : null,
    };
  }
  return { review, decide };
}
