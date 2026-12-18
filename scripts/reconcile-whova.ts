// Offline Whova -> Stoke People Universe reconciliation.
// Uses src/port/reconciliation.ts with an append-only SQLite ledger in
// reconciliation/whova/policy.sqlite and emits reviewed bindings.json.
// Raw Whova jids stay strictly inside private reconciliation/; never log PII or jids.
import assert from "node:assert/strict";
import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  matcher,
  sourceKey,
  type Decision,
  type Observation,
  type Recorded,
  type Review,
  type Target,
} from "../src/port/reconciliation";
import { resolveIngestionPaths } from "../src/port/sitePolicy";
import { cleanInlineText as cleanText, safeJson } from "./whova/helpers";

export const WHOVA_JID_SYSTEM = "whova.com/jid";
export const WHOVA_PROFILE_SYSTEM = "whova.com/profile";

export interface WhovaObservation extends Observation {
  isSpeaker: boolean;
  events: string[];
}

export interface WhovaBinding {
  key: string;
  target: string;
  targetName: string;
  names: string[];
}

export interface WhovaBindingsFile {
  format: 1;
  generatedAt: string;
  bindings: WhovaBinding[];
}

export function collectWhovaObservations(whovaDb: Database): WhovaObservation[] {
  const byKey = new Map<
    string,
    { names: Set<string>; contexts: Set<string>; events: Set<string>; isSpeaker: boolean }
  >();
  const pidToKey = new Map<string, string>();

  const touch = (key: string, eventId: string, name?: string, affiliation?: string, isSpeaker = false) => {
    let row = byKey.get(key);
    if (!row) {
      row = { names: new Set(), contexts: new Set(), events: new Set(), isSpeaker: false };
      byKey.set(key, row);
    }
    if (eventId) row.events.add(eventId);
    const n = cleanText(name);
    if (n) row.names.add(n);
    const aff = cleanText(affiliation);
    if (aff) row.contexts.add(aff);
    if (isSpeaker) row.isSpeaker = true;
  };

  for (const r of whovaDb
    .query<
      { event_id: string; profile_id: string; name: string; affiliation: string | null; is_speaker: number; jid: string | null },
      []
    >("SELECT event_id, profile_id, name, affiliation, is_speaker, jid FROM people")
    .iterate()) {
    const eventId = cleanText(r.event_id);
    const pid = cleanText(r.profile_id);
    const jid = cleanText(r.jid);
    if (!eventId || !pid) continue;
    const key = jid ? sourceKey(WHOVA_JID_SYSTEM, jid) : sourceKey(WHOVA_PROFILE_SYSTEM, `${eventId}:${pid}`);
    pidToKey.set(`${eventId}:${pid}`, key);
    touch(key, eventId, r.name, r.affiliation ?? undefined, Boolean(r.is_speaker));
  }

  for (const s of whovaDb
    .query<{ event_id: string; speakers_json: string | null }, []>("SELECT event_id, speakers_json FROM sessions")
    .iterate()) {
    const eventId = cleanText(s.event_id);
    if (!eventId || !s.speakers_json) continue;
    for (const group of safeJson<any[]>(s.speakers_json, [])) {
      const list = Array.isArray(group?.list) ? group.list : Array.isArray(group) ? group : [group];
      for (const sp of list) {
        const name = cleanText(sp?.name);
        const pid = cleanText(sp?.pid != null ? String(sp.pid) : "");
        if (!name || !pid) continue;
        const pk = `${eventId}:${pid}`;
        const existingKey = pidToKey.get(pk);
        const key = existingKey ?? sourceKey(WHOVA_PROFILE_SYSTEM, pk);
        if (!existingKey) pidToKey.set(pk, key);
        touch(key, eventId, name, cleanText(sp?.aff) || undefined, true);
      }
    }
  }

  return [...byKey.entries()]
    .map(
      ([key, row]): WhovaObservation => ({
        key,
        names: [...row.names].sort(),
        handles: [],
        contexts: [...row.contexts].sort(),
        isSpeaker: row.isSpeaker,
        events: [...row.events].sort(),
      }),
    )
    .sort((a, b) => a.key.localeCompare(b.key));
}

export function enrichTargetsWithCommunityOrgs(
  targets: Target[],
  communityDb?: Database,
  communityPolicyDb?: Database,
): Target[] {
  if (!communityDb || !communityPolicyDb) return targets;
  const subjectToTarget = new Map<string, string>();
  for (const row of communityPolicyDb
    .query<{ subject: string; event: string }, []>("SELECT subject, event FROM decisions ORDER BY seq")
    .iterate()) {
    const ev = safeJson<Recorded | null>(row.event, null);
    if (!ev) continue;
    if ((ev.action === "link" || ev.action === "new") && ev.target) subjectToTarget.set(row.subject, ev.target);
    else if (ev.action === "reopen" || ev.action === "hold") subjectToTarget.delete(row.subject);
  }
  const orgsByTarget = new Map<string, Set<string>>();
  for (const e of communityDb
    .query<{ affiliate_code: string; source_id: string; organization_label: string | null }, []>(
      "SELECT affiliate_code, source_id, organization_label FROM directory_entries WHERE kind='Person'",
    )
    .iterate()) {
    const org = cleanText(e.organization_label);
    if (!org) continue;
    const key = sourceKey("hl7.org/directory/" + e.affiliate_code, e.source_id);
    const tid = subjectToTarget.get(key);
    if (!tid) continue;
    let set = orgsByTarget.get(tid);
    if (!set) orgsByTarget.set(tid, (set = new Set()));
    set.add(org);
  }
  return targets.map((t) => {
    const extra = orgsByTarget.get(t.id);
    if (!extra?.size) return t;
    return {
      ...t,
      contexts: [...new Set([...(t.contexts ?? []), ...extra])].sort(),
    };
  });
}

export function proposeHighConfidenceDecisions(pending: Review[], reviewer: string): Decision[] {
  const out: Decision[] = [];
  for (const row of pending) {
    if (row.status !== "open" && row.status !== "changed") continue;
    const exact = row.candidates.filter((c) => c.signals.includes("same display name"));
    const normalized = row.candidates.filter((c) => c.signals.includes("same normalized name"));
    const top = exact.length ? exact : normalized;

    if (exact.length === 1 && normalized.length === 0) {
      out.push({
        key: row.source.key,
        action: "link",
        target: exact[0]!.id,
        targetName: exact[0]!.name,
        version: row.version,
        reviewer,
        reason: exact[0]!.signals.includes("shared affiliation")
          ? "unique exact display name match (affiliation confirmed)"
          : "unique exact display name match",
      });
      continue;
    }

    if (exact.length === 0 && normalized.length === 1) {
      out.push({
        key: row.source.key,
        action: "link",
        target: normalized[0]!.id,
        targetName: normalized[0]!.name,
        version: row.version,
        reviewer,
        reason: normalized[0]!.signals.includes("shared affiliation")
          ? "unique normalized name match (credentials/honorifics stripped, affiliation confirmed)"
          : "unique normalized name match (credentials/honorifics stripped)",
      });
      continue;
    }

    if (top.length > 1 || (exact.length === 1 && normalized.length > 0)) {
      const pool = exact.length > 1 ? exact : [...exact, ...normalized];
      const orgDisambig = pool.filter((c) => c.signals.includes("shared affiliation"));
      if (orgDisambig.length === 1) {
        out.push({
          key: row.source.key,
          action: "link",
          target: orgDisambig[0]!.id,
          targetName: orgDisambig[0]!.name,
          version: row.version,
          reviewer,
          reason: "exact/normalized name collision disambiguated by shared affiliation",
        });
      } else {
        out.push({
          key: row.source.key,
          action: "hold",
          version: row.version,
          reviewer,
          reason: "ambiguous multi-candidate name collision; requires human review",
        });
      }
      continue;
    }

    // No exact or normalized name match: allow given+family ONLY when uniquely confirmed by shared affiliation
    const givenFamilyAff = row.candidates.filter(
      (c) => c.signals.includes("given and family") && c.signals.includes("shared affiliation"),
    );
    if (givenFamilyAff.length === 1) {
      out.push({
        key: row.source.key,
        action: "link",
        target: givenFamilyAff[0]!.id,
        targetName: givenFamilyAff[0]!.name,
        version: row.version,
        reviewer,
        reason: "given and family name match confirmed by shared affiliation",
      });
    }
  }
  return out;
}

export function reconcileWhova(
  policyDb: Database,
  sources: Observation[],
  targets: Target[],
  decisions: Decision[] = [],
  opts?: { autoSeed?: { reviewer: string } },
) {
  assert(new Set(targets.map((t) => t.id)).size === targets.length, "Duplicate Practitioner ID");
  const rows = new Map(sources.map((o) => [o.key, o]));
  assert(rows.size === sources.length, "Duplicate Whova observation key");

  policyDb.exec(`
    create table if not exists decisions(seq integer primary key, subject text not null, event text not null);
    create table if not exists observed(subject text primary key, version text not null);
    create trigger if not exists keep_decisions before delete on decisions begin select raise(abort,'Keep decision history'); end;
    create trigger if not exists preserve_decisions before update on decisions begin select raise(abort,'Append a correction'); end;
  `);

  return policyDb
    .transaction(() => {
      const history = new Map<string, Recorded[]>();
      for (const row of policyDb
        .query<{ subject: string; event: string }, []>("select subject, event from decisions order by seq")
        .iterate()) {
        const list = history.get(row.subject) ?? [];
        list.push(JSON.parse(row.event));
        history.set(row.subject, list);
      }

      const targetById = new Map(targets.map((t) => [t.id, t]));
      const m = matcher(targets);

      const save = policyDb.prepare("insert into decisions(subject, event) values(?, ?)");
      const applyDecision = (d: Decision) => {
        const source = rows.get(d.key);
        if (!source) throw Error("Missing Whova source for review");
        const events = history.get(d.key) ?? [];
        const event = m.decide(source, events, d);
        save.run(d.key, JSON.stringify(event));
        events.push(event);
        history.set(d.key, events);
        return source;
      };
      for (const d of decisions) applyDecision(d);

      // Single pass over all observations with one matcher() instance and one history load.
      const reviews = new Map<string, Review>();
      const initialPending: Review[] = [];
      for (const source of sources) {
        const item = m.review(source, history.get(source.key) ?? []);
        reviews.set(source.key, item);
        if (!item.target && item.status !== "held") initialPending.push(item);
      }

      const seeded = { linked: 0, held: 0 };
      if (opts?.autoSeed && initialPending.length > 0) {
        const proposed = proposeHighConfidenceDecisions(initialPending, opts.autoSeed.reviewer);
        for (const d of proposed) {
          if (d.action === "link") seeded.linked++;
          else if (d.action === "hold") seeded.held++;
          const source = applyDecision(d);
          reviews.set(d.key, m.review(source, history.get(d.key) ?? []));
        }
      }

      const seen = policyDb.prepare("insert into observed values(?, ?)");
      policyDb.exec("delete from observed");

      const resolved: Review[] = [];
      const held: Review[] = [];
      const pending: Review[] = [];
      const bindings: WhovaBinding[] = [];
      const counts: Record<string, number> = {};

      for (const source of sources) {
        const item = reviews.get(source.key)!;
        counts[item.status] = (counts[item.status] ?? 0) + 1;
        seen.run(source.key, item.version);
        if (item.target) {
          resolved.push(item);
          bindings.push({
            key: source.key,
            target: item.target,
            targetName: targetById.get(item.target)?.name ?? source.names[0] ?? item.target,
            names: source.names,
          });
        } else if (item.status === "held") {
          held.push(item);
        } else {
          pending.push(item);
        }
      }

      return { bindings, resolved, held, pending, counts, seeded };
    })
    .immediate();
}

export async function fetchCanonicalTargetsFromFhir(fhirBase: string): Promise<Target[]> {
  const base = fhirBase.replace(/\/+$/, "");
  const out: Target[] = [];
  let nextUrl: string | undefined = `${base}/Practitioner?_elements=id,name,active,extension&_count=500`;
  while (nextUrl) {
    const res: Response = await fetch(nextUrl, { headers: { accept: "application/fhir+json" } });
    assert(res.ok, `Failed to fetch canonical Practitioners (${res.status}) from ${nextUrl}`);
    const bundle = (await res.json()) as any;
    for (const entry of bundle.entry ?? []) {
      const r = entry?.resource;
      if (r?.resourceType !== "Practitioner" || typeof r.id !== "string") continue;
      if (/^(?:u-|sim-|jira-unknown$|cf-unknown$|whova-p-)/.test(r.id)) continue;
      if ((r.extension ?? []).some((e: any) => String(e?.url).includes("profile-destination"))) continue;
      const name = (r.name ?? [])
        .map((n: any) => cleanText(n?.text) || [cleanText(n?.given?.join(" ")), cleanText(n?.family)].filter(Boolean).join(" "))
        .find(Boolean);
      if (!name) continue;
      out.push({ id: r.id, name });
    }
    const nextLink = (bundle.link ?? []).find((l: any) => l?.relation === "next");
    nextUrl = typeof nextLink?.url === "string" ? nextLink.url : undefined;
  }
  return out;
}

if (import.meta.main) {
  process.umask(0o077);
  const args = process.argv.slice(2);
  const paths = resolveIngestionPaths();
  let whovaPath = paths.exports.whova;
  let outDir = paths.overlays.whova;
  let fhirBase = "http://127.0.0.1:8798/fhir";
  let peoplePath: string | undefined;
  let communityDbPath: string | undefined = existsSync(paths.exports.community) ? paths.exports.community : undefined;
  let communityPolicyPath: string | undefined = existsSync(join(paths.overlays.community, "inputs/policy.sqlite"))
    ? join(paths.overlays.community, "inputs/policy.sqlite")
    : undefined;
  let autoSeed = false;
  let reviewer = "whova-reconcile-seed";

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--whova") whovaPath = resolve(args[++i]!);
    else if (a === "--out") outDir = resolve(args[++i]!);
    else if (a === "--fhir-base") fhirBase = args[++i]!;
    else if (a === "--people") peoplePath = resolve(args[++i]!);
    else if (a === "--community-db") communityDbPath = resolve(args[++i]!);
    else if (a === "--community-policy") communityPolicyPath = resolve(args[++i]!);
    else if (a === "--auto-seed") autoSeed = true;
    else if (a === "--reviewer") reviewer = args[++i]!;
    else {
      throw Error(
        "Usage: reconcile-whova.ts [--whova PATH] [--out DIR] [--fhir-base URL | --people PATH] [--community-db PATH] [--community-policy PATH] [--auto-seed] [--reviewer NAME]",
      );
    }
  }

  mkdirSync(outDir, { recursive: true, mode: 0o700 });
  chmodSync(outDir, 0o700);

  let rawTargets: Target[];
  if (peoplePath) {
    rawTargets = JSON.parse(readFileSync(peoplePath, "utf8"));
  } else {
    rawTargets = await fetchCanonicalTargetsFromFhir(fhirBase);
  }

  const commDb = communityDbPath && existsSync(communityDbPath) ? new Database(communityDbPath, { readonly: true }) : undefined;
  const commPolicy =
    communityPolicyPath && existsSync(communityPolicyPath)
      ? new Database(communityPolicyPath, { readonly: true })
      : undefined;
  const targets = enrichTargetsWithCommunityOrgs(rawTargets, commDb, commPolicy);
  commDb?.close();
  commPolicy?.close();

  const whovaDb = new Database(whovaPath, { readonly: true });
  const observations = collectWhovaObservations(whovaDb);
  whovaDb.close();

  const policyPath = join(outDir, "policy.sqlite");
  const policyDb = new Database(policyPath, { create: true, strict: true });
  try {
    const result = reconcileWhova(
      policyDb,
      observations,
      targets,
      [],
      autoSeed ? { autoSeed: { reviewer } } : undefined,
    );
    const { seeded } = result;

    const bindingsFile: WhovaBindingsFile = {
      format: 1,
      generatedAt: new Date().toISOString(),
      bindings: result.bindings,
    };
    const bindingsPath = join(outDir, "bindings.json");
    writeFileSync(bindingsPath, JSON.stringify(bindingsFile, null, 2) + "\n", { mode: 0o600 });
    chmodSync(bindingsPath, 0o600);
    chmodSync(policyPath, 0o600);

    // Aggregate summary only (strictly zero PII / zero raw jids)
    const obsByKey = new Map(observations.map((o) => [o.key, o]));
    const distinctTargets = new Set(result.bindings.map((b) => b.target));
    const speakerTargets = new Set(result.bindings.filter((b) => obsByKey.get(b.key)?.isSpeaker).map((b) => b.target));
    const speakerBindings = result.bindings.filter((b) => obsByKey.get(b.key)?.isSpeaker).length;

    console.log(
      JSON.stringify(
        {
          observed: observations.length,
          canonicalTargets: targets.length,
          seeded,
          counts: result.counts,
          bindings: result.bindings.length,
          speakerBindings,
          distinctCanonicalPractitioners: distinctTargets.size,
          distinctSpeakerPractitioners: speakerTargets.size,
          heldForHumanReview: result.held.length,
          openPending: result.pending.length,
        },
        null,
        2,
      ),
    );
  } finally {
    policyDb.close();
  }
}
