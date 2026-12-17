// bun --no-env-file scripts/community-unmapped.ts INPUTS RUN PRIVATE_DIR FRESH_STEM
// Review-only classification. A synthetic write is still part of the frozen
// snapshot. Do not delete it, renumber it or infer a Jira mapping from its key.
import { createHash } from "node:crypto";
import { join, sep } from "node:path";
import { readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { isDeepStrictEqual as same } from "node:util";
import { CS_ISSUE_TYPE, CS_STATE, EXT, fieldExtension, SYS_ISSUE_KEY } from "../src/model";
import { indexedValues } from "../src/engine/search/text";
import type { Head } from "../src/port/communityResources";
import { digest, records } from "./community-resources";

const reason = "unmapped-without-jira-identifier";
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const person = /^Practitioner\/load-reader-(?:0|[1-9]\d?|[123]\d\d)$/;
const taskKey = /^Task\/[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/;
type Ticket = { key: string; subject: string; jiraId?: string };
type Evidence = {
  heads: () => Iterable<Head>;
  activity: Iterable<Head>;
  mappings: Iterable<Ticket>;
  conflicts: Iterable<{ key: string; reason: string }>;
  outside: Iterable<{ subject: string }>;
  receipts: Iterable<Omit<Head, "body"> & { sha256: string }>;
};

// Reproduce engine-capacity.ts --sampled-writes and the defaults from
// engine-contention-check.ts. The two free-text fields vary independently
// of the issue number and the creating actor. Require the *pair* to match.
function sample(r: any) {
  const terms = indexedValues(r);
  const summary = terms.find((t) => t.code === "summary")?.value;
  const narrative = terms.find((t) => t.code === "_text")?.value;
  if (!summary || !narrative) return;
  // PostgreSQL left() counts code points.
  const prefix = [...narrative].slice(0, 4000).join("");
  const body = (prefix.startsWith(summary) ? prefix.slice(summary.length) : prefix).trim();
  if (body) return JSON.stringify([summary, body]);
}

function expectedShape(resource: any, actor: string) {
  const reference = (url: string, reference: string) => ({ url, valueReference: { reference } });
  return (
    resource.status === "requested" &&
    resource.intent === "order" &&
    resource.priority === "urgent" &&
    same(resource.requester, { reference: actor }) &&
    same(resource.businessStatus, {
      coding: [{ system: CS_STATE, code: "submitted", display: "Submitted" }],
      text: "Submitted",
    }) &&
    same(resource.code, {
      coding: [{ system: CS_ISSUE_TYPE, code: "change-request", display: "Change Request" }],
    }) &&
    same(resource.extension, [
      reference(EXT.issueTracker, "Basic/tracker-fhir"),
      reference(EXT.issueSpace, "Group/cf-fmg"),
      fieldExtension({ key: "workgroup", type: "choice" }, "Biomedical Research & Regulation"),
      fieldExtension({ key: "specification", type: "choice" }, "Concurrent creation test"),
      reference(EXT.involved, actor),
      reference(EXT.modifiedBy, actor),
    ]) &&
    same(
      Object.keys(resource).sort(),
      [
        "resourceType",
        "extension",
        "identifier",
        "status",
        "businessStatus",
        "intent",
        "priority",
        "code",
        "description",
        "executionPeriod",
        "authoredOn",
        "lastModified",
        "requester",
        "note",
        "text",
        "id",
        "meta",
      ].sort()
    ) &&
    same(Object.keys(resource.meta).sort(), ["lastUpdated", "versionId"]) &&
    resource.note?.length === 1 &&
    same(Object.keys(resource.note[0]), ["text"])
  );
}

export function classify(input: Evidence) {
  const keys = new Set<string>(),
    outside = new Set<string>();
  for (const row of input.conflicts)
    if (row.reason === reason) {
      if (!row.key.startsWith("Task/") || keys.has(row.key)) throw Error("Duplicate or invalid hold");
      keys.add(row.key);
    }
  for (const { subject } of input.outside) {
    if (outside.has(subject)) throw Error("Repeated missing subject");
    outside.add(subject);
  }
  const receipts = new Map<string, { version: number; sha256: string }>();
  for (const r of input.receipts)
    if (keys.has(r.key)) {
      if (r.scope !== "public" || receipts.has(r.key)) throw Error("Unexpected receipt");
      receipts.set(r.key, r);
    }
  const held = new Map<string, any>(),
    pool: { key: string; rank: string }[] = [];
  const incoming = new Map<string, Set<string>>();
  const seen = new Set<string>();
  for (const row of input.heads()) {
    if (seen.has(row.key) || row.scope !== "public") throw Error("Expected distinct public heads");
    seen.add(row.key);
    if (keys.has(row.key)) {
      const r = JSON.parse(row.body);
      if (
        receipts.get(row.key)?.sha256 !== sha(row.body) ||
        receipts.get(row.key)?.version !== row.version ||
        r.resourceType + "/" + r.id !== row.key ||
        r.meta?.versionId !== String(row.version)
      )
        throw Error("Task differs from reviewed head");
      held.set(row.key, r);
    }
    if (row.key.startsWith("Task/jira-fhir-")) {
      const text = JSON.parse(row.body).description;
      if (typeof text === "string" && [...text].length >= 12 && [...text].length <= 140)
        pool.push({
          key: row.key,
          rank: createHash("md5")
            .update("write-" + row.key)
            .digest("hex"),
        });
    }
    // Count incoming FHIR references in this slice only. The activity
    // projection intentionally omits other resources' target references.
    if (row.body.includes("Task/"))
      JSON.parse(row.body, (name, value) => {
        if (name === "reference" && typeof value === "string") {
          const target = value.split("/_history/")[0];
          if (keys.has(target)) {
            if (!incoming.has(target)) incoming.set(target, new Set());
            incoming.get(target)!.add(row.key);
          }
        }
        return value;
      });
  }
  if (held.size !== keys.size) throw Error("Missing held Task");
  const selected = new Set(
    pool
      .sort((a, b) => a.rank.localeCompare(b.rank))
      .slice(0, 512)
      .map((v) => v.key)
  );
  const samples = new Map<string, string[]>();
  for (const row of input.heads())
    if (selected.has(row.key)) {
      const pair = sample(JSON.parse(row.body));
      if (pair) samples.set(pair, [...(samples.get(pair) ?? []), row.key]);
    }
  const readers = new Set<string>(),
    actors = new Map<string, string>();
  for (const row of input.activity) {
    if (!keys.has(row.key) && !person.test(row.key)) continue;
    const r = JSON.parse(row.body);
    if (
      row.scope !== "public" ||
      row.key !== r.resourceType + "/" + r.id ||
      readers.has(row.key) ||
      actors.has(row.key)
    )
      throw Error("Unexpected public activity projection");
    if (keys.has(row.key)) actors.set(row.key, r.requester?.reference);
    else if (r.active === true) readers.add(row.key);
  }
  const missing = new Map<string, Ticket>();
  for (const row of input.mappings) {
    if (keys.has(row.subject)) throw Error("Held Task has a reviewed mapping");
    if (!outside.has(row.subject)) continue;
    if (missing.has(row.key) || seen.has(row.subject)) throw Error("Conflicting source subject");
    missing.set(row.key, { key: row.key, subject: row.subject, jiraId: row.jiraId });
  }
  if (missing.size !== outside.size || new Set([...missing.values()].map((m) => m.subject)).size !== outside.size)
    throw Error("Incomplete outside-snapshot evidence");
  const rows = [...held]
    .map(([key, r]) => {
      const actor = r.requester?.reference,
        issueKey = r.identifier?.find((i: any) => i.system === SYS_ISSUE_KEY)?.value;
      const matches = samples.get(JSON.stringify([r.description, r.note?.[0]?.text])) ?? [];
      const incomingHeads = [...(incoming.get(key) ?? [])].sort();
      const classification =
        !taskKey.test(key) ||
        r.meta.versionId !== "1" ||
        !/^FHIR-\d+$/.test(issueKey) ||
        !same(r.identifier, [{ system: SYS_ISSUE_KEY, value: issueKey }])
          ? "identity-review"
          : !readers.has(actor) || (actors.has(key) && actors.get(key) !== actor)
          ? "actor-review"
          : !expectedShape(r, actor)
          ? "form-review"
          : matches.length !== 1
          ? "sample-review"
          : incomingHeads.length
          ? "reference-review"
          : "capacity-write";
      return {
        key,
        version: Number(r.meta.versionId),
        sha256: receipts.get(key)?.sha256,
        issueKey,
        actor,
        classification,
        activityCorroborated: actors.has(key) && actors.get(key) === actor,
        matchedSamples: matches,
        incomingHeads,
        numberCollision: missing.get(issueKey),
      };
    })
    .sort((a, b) => a.key.localeCompare(b.key));
  const capacity = rows.filter((r) => r.classification === "capacity-write");
  const collisions = rows.filter((r) => r.numberCollision);
  const summary = {
    held: rows.length,
    capacityWrites: capacity.length,
    unresolved: rows.length - capacity.length,
    distinctSamples: new Set(capacity.map((r) => r.matchedSamples[0])).size,
    distinctReaders: new Set(capacity.map((r) => r.actor)).size,
    corroboratedRequesters: capacity.filter((r) => r.activityCorroborated).length,
    withIncomingHeadReferences: rows.filter((r) => r.incomingHeads.length).length,
    outsideSnapshot: outside.size,
    numericCollisions: collisions.length,
    affectedOutsideSubjects: new Set(collisions.map((r) => r.numberCollision!.subject)).size,
  };
  return { summary, rows };
}

export function evaluate(inputs: string, run: string) {
  const file = join(run, "manifest.json"),
    manifest = JSON.parse(readFileSync(file, "utf8"));
  const dir = join(run, "issues"),
    info = JSON.parse(readFileSync(join(dir, "summary.json"), "utf8"));
  const check = () => {
    for (const path of ["issue-heads.ndjson", "public-heads.ndjson", "units/issues.ndjson"])
      if (digest(join(inputs, path)) !== manifest.inputs[path]) throw Error("Source drift");
    if (manifest.inputs["units/issues.ndjson"] !== info.packet["issues.ndjson"]) throw Error("Unit review drift");
    for (const path of ["inputs.ndjson", "conflicts.ndjson", "outside-snapshot.ndjson"])
      if (digest(join(dir, path)) !== info.files[path]) throw Error("Conversion drift");
  };
  const stamp = digest(file);
  check();
  const result = classify({
    heads: () => records(join(inputs, "issue-heads.ndjson")),
    activity: records(join(inputs, "public-heads.ndjson")),
    mappings: records(join(inputs, "units/issues.ndjson")),
    conflicts: records(join(dir, "conflicts.ndjson")),
    outside: records(join(dir, "outside-snapshot.ndjson")),
    receipts: records(join(dir, "inputs.ndjson")),
  });
  check();
  if (
    digest(file) !== stamp ||
    result.summary.held !== (info.conflicts[reason] ?? 0) ||
    result.summary.outsideSnapshot !== info.outsideSnapshot
  )
    throw Error("Manifest or counts changed");
  return { manifest: stamp, ...result };
}

if (import.meta.main) {
  process.umask(0o077);
  try {
    const [inputs, run, out, stem, ...extra] = process.argv.slice(2);
    const dir = realpathSync(out),
      stat = statSync(dir),
      repo = realpathSync(join(import.meta.dir, ".."));
    if (
      !stem ||
      extra.length ||
      !/^[a-zA-Z0-9_-]+$/.test(stem) ||
      dir === repo ||
      dir.startsWith(repo + sep) ||
      stat.uid !== process.getuid?.() ||
      stat.mode & 0o077
    )
      throw Error("Use an owner-only output directory outside the repository");
    const result = evaluate(inputs, run);
    writeFileSync(join(dir, stem + ".json"), JSON.stringify(result, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    console.log(result.summary);
  } catch {
    console.error(
      "Review stopped. Check the frozen input and run directories, then choose a fresh private output name."
    );
    process.exitCode = 1;
  }
}
