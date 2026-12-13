// Seeded traffic and derived action dates. Neither is a security audit trail.
import { EXT, NS, SYS_ISSUE_KEY } from "../model";
import { archiveRoot } from "../wiki/archive";
import { CS_WIKI, EXT_PAGE, isDraft } from "../wiki/model";
import { readBallotLink } from "../workflow/ballot-links";
import type { View } from "./catalog";

export const auditView: View = {
  name: "activity",
  resource: "AuditEvent",
  title: "Activity events",
  description:
    "One event per action on a page or issue. Join target to Task/id or Composition/id and evidence to the source record. Scenario records the data origin.",
  columns: {
    event_id: "id",
    recorded: "recorded",
    action: "action",
    target: "entity[0].what.reference",
    actor: "agent[0].who.identifier.value",
    version: "entity[0].detail[0].value",
    event_kind: "subtype[0].code",
    evidence: "entity[1].what.reference",
    scenario: "meta.tag[1].code",
  },
};

// This fast path applies only to the exact AuditEvents constructed below.
// The test runs the published FHIRPath columns against the same events.
export function auditRow(e: any): Record<string, string | null> {
  return {
    event_id: e.id,
    recorded: e.recorded,
    action: e.action,
    target: e.entity[0].what.reference,
    actor: e.agent[0].who.identifier.value,
    version: e.entity[0].detail?.[0].valueString ?? null,
    event_kind: e.subtype[0].code,
    evidence: e.entity[1].what.reference,
    scenario: e.meta.tag[1].code,
  };
}

const day = 86400000;
const system = NS + "/CodeSystem/activity-simulation";
const observer = { identifier: { system: NS + "/sid/simulator", value: "stoke-replay-v1" } };
const type = { system: "http://terminology.hl7.org/CodeSystem/audit-event-type", code: "rest" };
const localId = /^[a-zA-Z0-9.-]{1,64}$/;
const parent = /^(Task|Composition)\/[a-zA-Z0-9.-]{1,64}$/;

// Seed each source separately, so streaming order and the number of input rows
// cannot change a person's synthetic reads. The generator never reads real names.
function seedFor(key: string) {
  let h = 2166136261;
  for (let i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), 16777619);
  return h >>> 0;
}

function instant(date: unknown) {
  if (typeof date !== "string" || !/^\d{4}-\d\d-\d\d(?:$|T.*(?:Z|[+-]\d\d:\d\d)$)/.test(date)) return NaN;
  return Date.parse(date);
}

function revisionCount(r: any) {
  if (!/^cf-\d+$/.test(r.id)) return 1;
  const md = r.section?.[0]?.extension?.find((e: any) => e.url === EXT_PAGE.markdown)?.valueMarkdown;
  const n = typeof md === "string" && /^<!-- Ported from Confluence \S+ \(version (\d+), last edited by /.exec(md);
  // A page author can change the hint. Never turn it into an unbounded loop.
  return n ? Math.min(1000, Math.max(1, Number(n[1]))) : 1;
}

export function* history(r: any, asOf = Date.now(), seed = true): Generator<any> {
  if (!r?.id || !localId.test(r.id) || r.meta?.security?.length || !Number.isFinite(asOf)) return;
  const evidence = r.resourceType + "/" + r.id;
  const basis = seedFor(evidence);
  const prefix = "sim-" + Bun.hash.xxHash64(evidence).toString(36);
  let sequence = 0;
  let rand = basis;
  function pick(n: number) {
    rand = (Math.imul(1664525, rand) + 1013904223) >>> 0;
    return Math.floor((rand / 4294967296) * n);
  }
  function event(
    t: number,
    target: string,
    action: "R" | "U" | "C",
    kind: string,
    scenario: "synthetic" | "replay",
    version?: string
  ) {
    const actor = "sim-" + (1 + pick(2048));
    return {
      resourceType: "AuditEvent",
      id: prefix + "-" + (scenario === "replay" ? "r-" : "") + sequence++,
      meta: {
        tag: [
          { system, code: "simulated" },
          { system, code: scenario },
        ],
      },
      type,
      subtype: [{ system, code: kind }],
      action,
      recorded: new Date(t).toISOString(),
      outcome: "0",
      agent: [{ requestor: true, who: { identifier: { system: NS + "/sid/simulated-actor", value: actor } } }],
      source: { observer },
      entity: [
        { what: { reference: target }, ...(version ? { detail: [{ type: "revision", valueString: version }] } : {}) },
        { what: { reference: evidence } },
      ],
    };
  }
  function* views(target: string, at: number, n: number, delay: number, version?: string, until = Infinity) {
    if (!seed) return;
    for (let i = 0; i < n; i++) {
      const t = at + 1000 + pick(delay);
      const row = event(t, target, "R", "view", "synthetic", version);
      if (t <= asOf && t < until) yield row;
    }
  }
  if (r.resourceType === "Task") {
    const at = instant(r.authoredOn);
    if (!(at <= asOf) || !r.identifier?.some((x: any) => x.system === SYS_ISSUE_KEY)) return;
    yield event(at, evidence, "C", "issue_create", "replay");
    yield* views(evidence, at, pick(3), day);
  } else if (r.resourceType === "QuestionnaireResponse") {
    const at = instant(r.authored);
    const target = r.subject?.reference;
    const record = r.extension?.find((e: any) => e.url === EXT.transitionRecord);
    const code = record?.extension?.find((e: any) => e.url === "code")?.valueCode;
    // Creation is anchored on Task.authoredOn. Don't double count its answer.
    if (
      !(at <= asOf) ||
      !["completed", "amended"].includes(r.status) ||
      !parent.test(target) ||
      !target.startsWith("Task/") ||
      !code ||
      /^create($|-)/.test(code)
    )
      return;
    yield event(at, target, "U", "transition", "replay");
    // A shared link around a decision can bring a group to the same issue.
    const burst = /^(resolve-|reopen$|defer$)/.test(code) && pick(4) === 0;
    yield* views(target, at, burst ? 5 + pick(12) : pick(3) === 0 ? 1 : 0, burst ? 180000 : day);
  } else if (r.resourceType === "Communication") {
    const at = instant(r.sent);
    const target = r.partOf?.[0]?.reference;
    if (!(at <= asOf) || r.status !== "completed" || !parent.test(target) || target.endsWith("-draft")) return;
    yield event(at, target, "C", "comment", "replay");
    yield* views(target, at, pick(2), 3600000);
  } else if (r.resourceType === "Provenance") {
    // Single-target ordinary issue edits only. Transition, import batch,
    // comment and page provenance would duplicate other rows.
    if (r.target?.length !== 1) return;
    const at = instant(r.recorded);
    if (!(at <= asOf)) return;
    const ballot = readBallotLink(r);
    if (
      !ballot &&
      !r.activity?.coding?.some(
        (c: any) => c.system === "http://terminology.hl7.org/CodeSystem/v3-DataOperation" && c.code === "UPDATE"
      )
    )
      return;
    const hit = /^(Task\/[a-zA-Z0-9.-]{1,64})(?:\/_history\/([a-zA-Z0-9.-]{1,64}))?$/.exec(r.target[0].reference);
    if (hit)
      yield event(
        at,
        hit[1],
        "U",
        ballot ? "ballot_link_" + ballot.action : "issue_edit",
        "replay",
        hit[2] && "hapi-" + hit[2]
      );
  } else if (r.resourceType === "Composition") {
    const published = instant(r.date);
    const source = r.extension?.find((e: any) => e.url === NS + "/StructureDefinition/import-source");
    const imported = instant(source?.extension?.find((x: any) => x.url === "last-edited")?.valueDateTime);
    // Keep old revisions anchored to Confluence even when a demo user republishes.
    const newer = imported < published;
    const at = newer ? imported : published;
    const until = newer ? published : Infinity;
    if (
      !(at <= asOf) ||
      !["final", "amended"].includes(r.status) ||
      isDraft(r) ||
      archiveRoot(r) ||
      !r.type?.coding?.some((c: any) => c.system === CS_WIKI && c.code === "wiki-page")
    )
      return;
    const count = revisionCount(r);
    const current = r.meta?.versionId && "hapi-" + r.meta.versionId;
    const version = newer ? undefined : current;
    yield event(at, evidence, count > 1 ? "U" : "C", "page_publish", "replay", version);
    let end = at;
    for (let i = count - 1; seed && i > 0; i--) {
      // Work backwards from the known publication. Most edits cluster together.
      const earlier = end - 60000 - (pick(4) === 0 ? pick(14 * day) : pick(3600000));
      const revision = "cf-" + i;
      yield event(earlier, evidence, i === 1 ? "C" : "U", "page_edit", "synthetic", revision);
      if (pick(4) === 0) yield* views(evidence, earlier, 1, end - earlier - 1000, revision);
      end = earlier;
    }
    yield* views(evidence, at, 1 + pick(7), day, version, until);
    // An occasional longer tail for revisits. Fixed offsets from publication
    // keep existing rows stable when the next generation extends the timeline.
    yield* views(evidence, at, 1 + pick(7), 365 * day, version, until);
    if (basis % 5 === 0) yield* views(evidence, at, 12, 6 * 365 * day, version, until);
    if (newer && published <= asOf) {
      yield event(published, evidence, "U", "page_publish", "replay", current);
      yield* views(evidence, published, 1 + pick(7), day, current);
    }
  }
}
