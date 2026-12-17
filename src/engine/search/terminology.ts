import type { TransactionSQL } from "bun";
import type { Parameter } from "../metadata";
import { SearchError, expressionTypes } from "./traversal";

// A primitive code has no indexed system. Only use an explicitly known
// binding, never infer membership from a matching spelling in another system.
export function terminologySource(kind: string, p: Parameter) {
  if (p.type !== "token") return;
  if (kind === "Task" && p.code === "status") return "http://hl7.org/fhir/task-status";
  const types = expressionTypes(p.expression, kind);
  if (types.length && types.every((t) => t === "Coding" || t === "CodeableConcept")) return "coding";
}

export type CodeMember = { system: string; code: string };

export type SubsumptionRequest = {
  direction: "above" | "below";
  system: string;
  code: string;
};

export type TerminologyRequest = {
  valueSets: string[];
  subsumptions: SubsumptionRequest[];
};

export type ResolvedTerminology = {
  valueSets: Map<string, readonly CodeMember[]>;
  subsumptions: Map<string, readonly CodeMember[]>;
};

export const maxTerminologyMembers = 50_000;
export const maxTerminologyBytes = 8 * 1024 * 1024;
const maxExpansionDepth = 64;
const maxConceptDepth = 128;
const maxTerminologyLookups = 128;
const absoluteUri = /^[a-z][a-z0-9+.-]*:[^|#\s]+$/i;
const canonicalVersion = /^[^|#\s]+$/;
const localValueSetRef = /^ValueSet\/([A-Za-z0-9.-]{1,64})$/;

export function subsumptionKey(req: SubsumptionRequest): string {
  return `${req.direction}\0${req.system}\0${req.code}`;
}

// Validate a token :above/:below (or _filter ss/sb) argument: requires explicit system|code.
export function parseSubsumptionRef(parts: string[], direction: "above" | "below"): SubsumptionRequest {
  if (parts.length !== 2 || !absoluteUri.test(parts[0]) || !parts[1])
    throw new SearchError("Token :above/:below requires system|code");
  return { direction, system: parts[0], code: parts[1] };
}

// Validate a ValueSet canonical reference (url, url|version, or ValueSet/id)
// and return its normalized lookup key.
export function parseValueSetRef(parts: string[]): string {
  if (parts.length < 1 || parts.length > 2) throw new SearchError("Invalid ValueSet reference");
  const [url, version] = parts;
  if (!localValueSetRef.test(url) && !absoluteUri.test(url)) throw new SearchError("Invalid ValueSet reference");
  if (version !== undefined) {
    if (!canonicalVersion.test(version)) throw new SearchError("Invalid ValueSet version");
    if (localValueSetRef.test(url))
      throw new SearchError("Relative ValueSet reference cannot include a |version");
    return url + "|" + version;
  }
  return url;
}

function splitCanonicalRef(canonical: string): { url: string; version?: string } {
  const pipe = canonical.indexOf("|");
  if (pipe < 0) return { url: canonical };
  return { url: canonical.slice(0, pipe), version: canonical.slice(pipe + 1) };
}

// Charge every visited item, including duplicates, excluded concepts and
// abstract grouping nodes, before building maps or emitting SQL bindings.
export class TerminologyBudget {
  private remaining = maxTerminologyMembers;
  private bytes = maxTerminologyBytes;
  charge(n = 1) {
    if ((this.remaining -= n) < 0) throw new SearchError("Terminology exceeds request member limit", 422);
  }

  // Raw resources, materialized pairs and SQL payloads have separate
  // aggregate limits. A short compose can repeat a very long system URI.
  chargeBytes(n: number) {
    if ((this.bytes -= n) < 0) throw new SearchError("Terminology exceeds request byte limit", 422);
  }

  serialize(members: CodeMember[]) {
    // Charge each escaped member and separator before constructing an array
    // string. The final closing bracket replaces the last separator.
    this.chargeBytes(1);
    const parts: string[] = [];
    for (const { system, code } of members) {
      if (system.length + code.length > this.bytes)
        throw new SearchError("Terminology exceeds request byte limit", 422);
      const json = JSON.stringify({ system, code });
      this.chargeBytes(Buffer.byteLength(json) + 1);
      parts.push(json);
    }
    return "[" + parts.join(",") + "]";
  }
}

// An extension-only primitive can carry a data-absent-reason. Never treat
// unknown interpretation, version, hierarchy or paging fields as absent.
function metadata(obj: any, ...fields: string[]) {
  return fields.some((field) => obj?.["_" + field] !== undefined);
}

function completeResource(r: any, type: string) {
  return (
    r?.resourceType === type &&
    !r.implicitRules &&
    !metadata(r, "implicitRules", "url", "version") &&
    !r.modifierExtension &&
    !r.meta?.tag?.some((t: any) => t?.code === "SUBSETTED")
  );
}

function isCode(value: unknown): value is string {
  return typeof value === "string" && !!value && !/[\0\r\n]/.test(value);
}

function unavailableExpansion(): never {
  throw new SearchError("ValueSet expansion is unavailable", 422);
}

// A standalone extractor has no reader transaction to resolve imports.
export function extractValueSetMembers(vs: any, budget = new TerminologyBudget()): CodeMember[] {
  const step = expandValueSet(vs, budget).next();
  if (!step.done) unavailableExpansion();
  return step.value;
}

// Local subset only. Reject incompleteness before negation can turn a
// missing member into a match. Inactive members are still members when
// explicitly enumerated. Abstract grouping nodes are never selectable.
function* expandValueSet(vs: any, budget: TerminologyBudget): Generator<string, CodeMember[], readonly CodeMember[]> {
  if (!completeResource(vs, "ValueSet")) unavailableExpansion();
  const members = new Map<string, CodeMember>();
  const key = (system: string, code: string) => {
    if (!isCode(system) || !absoluteUri.test(system) || !isCode(code)) unavailableExpansion();
    budget.chargeBytes(Buffer.byteLength(system) + Buffer.byteLength(code) + 1);
    return system + "\0" + code;
  };
  const expansion = vs.expansion;
  if (expansion !== undefined) {
    // Deliberately exclude filtered or parameterized expansions, missing
    // totals and mixed compose + expansion until completeness is provable.
    if (
      vs.compose !== undefined ||
      metadata(expansion, "offset", "total") ||
      !Number.isSafeInteger(expansion?.total) ||
      expansion.total < 0 ||
      (expansion.offset !== undefined && expansion.offset !== 0) ||
      expansion.parameter !== undefined ||
      expansion.modifierExtension ||
      expansion.extension
    )
      unavailableExpansion();
    const walk = (entries: any[], depth: number) => {
      if (!Array.isArray(entries) || depth > maxExpansionDepth) unavailableExpansion();
      budget.charge(entries.length);
      for (const entry of entries) {
        if (
          !entry ||
          typeof entry !== "object" ||
          metadata(entry, "system", "code", "abstract", "inactive", "version") ||
          entry.modifierExtension ||
          entry.extension ||
          entry.version !== undefined ||
          (entry.abstract !== undefined && typeof entry.abstract !== "boolean") ||
          (entry.inactive !== undefined && typeof entry.inactive !== "boolean")
        )
          unavailableExpansion();
        if (!entry.abstract) {
          const { system, code } = entry;
          members.set(key(system, code), { system, code });
        }
        if (entry.contains !== undefined) walk(entry.contains, depth + 1);
      }
    };
    if (expansion.contains !== undefined) walk(expansion.contains, 1);
    if (members.size !== expansion.total) unavailableExpansion();
    return [...members.values()];
  }
  const compose = vs.compose;
  if (
    !Array.isArray(compose?.include) ||
    !compose.include.length ||
    metadata(compose, "inactive", "lockedDate") ||
    compose.inactive !== undefined ||
    compose.lockedDate !== undefined ||
    compose.modifierExtension ||
    compose.extension
  )
    unavailableExpansion();
  for (const field of ["include", "exclude"]) {
    const groups = compose[field];
    if (field === "exclude" && groups === undefined) continue;
    if (!Array.isArray(groups) || !groups.length) unavailableExpansion();
    const apply = (system: string, code: string) => {
      const k = key(system, code);
      if (field === "include") members.set(k, { system, code });
      else members.delete(k);
    };
    for (const group of groups) {
      if (
        !group ||
        metadata(group, "system", "version", "valueSet") ||
        group.modifierExtension ||
        group.extension ||
        group.version !== undefined ||
        group.filter !== undefined
      )
        unavailableExpansion();
      if (group.valueSet !== undefined) {
        // Only a standalone, single canonical. Never guess how to combine
        // multiple criteria within a group, or follow a URL over the network.
        const refs = group.valueSet;
        if (
          group.system !== undefined ||
          group.concept !== undefined ||
          !Array.isArray(refs) ||
          refs.length !== 1 ||
          !isCode(refs[0])
        )
          unavailableExpansion();
        const { url, version } = splitCanonicalRef(refs[0]);
        if (!absoluteUri.test(url) || (version !== undefined && !canonicalVersion.test(version))) unavailableExpansion();
        budget.charge();
        const imported = yield refs[0];
        budget.charge(imported.length);
        for (const { system, code } of imported) apply(system, code);
        continue;
      }
      if (!Array.isArray(group.concept) || !group.concept.length) unavailableExpansion();
      budget.charge(group.concept.length);
      for (const item of group.concept) {
        if (metadata(item, "code") || item?.modifierExtension || item?.extension || item?.concept !== undefined) unavailableExpansion();
        apply(group.system, item?.code);
      }
    }
  }
  return [...members.values()];
}

// Explicit is-a systems only. Validate the entire hierarchy, not just the
// requested branch, before using a result under negation.
export function extractSubsumptionMembers(
  cs: any,
  direction: "above" | "below",
  system: string,
  targetCode: string,
  budget = new TerminologyBudget()
): CodeMember[] {
  const unavailable = (): never => {
    throw new SearchError("CodeSystem concepts are unavailable", 422);
  };
  if (
    !completeResource(cs, "CodeSystem") ||
    metadata(cs, "content", "hierarchyMeaning", "count", "supplements", "caseSensitive", "compositional", "versionNeeded") ||
    cs.versionNeeded === true ||
    cs.content !== "complete" ||
    cs.hierarchyMeaning !== "is-a" ||
    cs.url !== system ||
    cs.supplements ||
    cs.compositional === true ||
    cs.caseSensitive === false ||
    !Array.isArray(cs.concept) ||
    !cs.concept.length
  )
    unavailable();

  // Custom property definitions can remap or redefine parent and child.
  if (cs.property !== undefined) {
    if (!Array.isArray(cs.property)) unavailable();
    budget.charge(cs.property.length);
    for (const prop of cs.property) {
      if (!prop || prop.modifierExtension || metadata(prop, "code", "uri", "type")) unavailable();
      for (const relation of ["parent", "child"]) {
        const uri = "http://hl7.org/fhir/concept-properties#" + relation;
        if (
          (prop.code === relation || prop.uri === uri) &&
          (prop.code !== relation || prop.uri !== uri || prop.type !== "code")
        )
          unavailable();
      }
    }
  }
  const known = new Set<string>();
  const children = new Map<string, Set<string>>();
  const parents = new Map<string, Set<string>>();
  const add = (map: Map<string, Set<string>>, key: string, value: string) => {
    if (!map.has(key)) map.set(key, new Set());
    map.get(key)!.add(value);
  };
  const link = (parent: string, child: string) => {
    add(children, parent, child);
    add(parents, child, parent);
  };
  const walk = (concepts: any[], parentCode: string | undefined, depth: number) => {
    if (depth > maxConceptDepth || !Array.isArray(concepts)) unavailable();
    budget.charge(concepts.length);
    for (const item of concepts) {
      const code = item?.code;
      if (metadata(item, "code") || !isCode(code) || known.has(code) || item.modifierExtension) unavailable();
      known.add(code);
      if (parentCode) link(parentCode, code);
      if (item.property !== undefined) {
        if (!Array.isArray(item.property)) unavailable();
        budget.charge(item.property.length);
        for (const prop of item.property) {
          if (!prop || prop.modifierExtension || metadata(prop, "code", "valueCode")) unavailable();
          if (prop.code !== "parent" && prop.code !== "child") continue;
          if (!isCode(prop.valueCode)) unavailable();
          if (prop.code === "parent") link(prop.valueCode, code);
          else link(code, prop.valueCode);
        }
      }
      if (item.concept !== undefined) walk(item.concept, code, depth + 1);
    }
  };
  walk(cs.concept, undefined, 1);
  if (cs.count !== undefined && cs.count !== known.size) unavailable();
  for (const code of children.keys()) if (!known.has(code)) unavailable();
  for (const code of parents.keys()) if (!known.has(code)) unavailable();
  const indegree = new Map([...known].map((code) => [code, parents.get(code)?.size ?? 0]));
  const roots = [...known].filter((code) => !indegree.get(code));
  for (const code of roots) {
    for (const child of children.get(code) ?? []) {
      const count = indegree.get(child)! - 1;
      indegree.set(child, count);
      if (count === 0) roots.push(child);
    }
  }
  if (roots.length !== known.size) unavailable();
  if (!known.has(targetCode)) return [];
  const edges = direction === "below" ? children : parents;
  const result = new Set([targetCode]);
  for (const current of result) for (const next of edges.get(current) ?? []) result.add(next);
  budget.chargeBytes(result.size * (Buffer.byteLength(system) + 1));
  return [...result].map((code) => {
    budget.chargeBytes(Buffer.byteLength(code));
    return { system, code };
  });
}
// Resolve ValueSet canonicals and CodeSystem subsumptions against visible, live
// resources inside the caller's engine_reader RLS transaction. Missing, deleted,
// and hidden terminology resources produce identical 422 errors (no disclosure).
export async function resolveTerminology(
  tx: TransactionSQL,
  request: TerminologyRequest
): Promise<ResolvedTerminology> {
  const budget = new TerminologyBudget();
  if (request.valueSets.length + request.subsumptions.length > maxTerminologyLookups)
    throw new SearchError("Terminology exceeds request lookup limit", 422);
  const valueSets = new Map<string, readonly CodeMember[]>();
  const subsumptions = new Map<string, readonly CodeMember[]>();
  // Limit the transfer itself. The second row only signals ambiguity.
  // Avoid returning either body when two visible heads match.
  let remaining = maxTerminologyBytes;
  async function read(kind: "ValueSet" | "CodeSystem", url: string, version?: string) {
    const local = kind === "ValueSet" && localValueSetRef.test(url);
    const predicate = local ? "r.key = $3" : `r.key in (
      select t.key from term t
      where t.code='@canonical' and t.folded_digest=md5(lower($3))::uuid and t.value=$3
    )`;
    const rows = await tx.unsafe(
      `select case when count(*) over () = 1 and octet_length(body) <= $1 then body end as body
         from (
           select v.body from resource r
           join revision v on v.key = r.key and v.version = r.current_version
           where r.kind = $2 and not r.deleted and ${predicate}
             ${version === undefined ? "" : "and (v.body::jsonb->>'version') = $4"}
           limit 2
         ) visible`,
      [remaining, kind, url, ...(version === undefined ? [] : [version])]
    );
    if (rows.length !== 1) throw new SearchError(kind + " not found or inaccessible", 422);
    const body = rows[0].body;
    if (!body || (remaining -= Buffer.byteLength(body)) < 0)
      throw new SearchError("Terminology exceeds request byte limit", 422);
    return JSON.parse(body);
  }
  // Resolve each canonical once per reader transaction. Charge imported
  // members on every use, including cached exclusions and duplicates.
  const expanding = new Set<string>();
  const expanded = new Map<string, readonly CodeMember[]>();
  async function resolveSet(canonical: string): Promise<readonly CodeMember[]> {
    const cached = expanded.get(canonical);
    if (cached) return cached;
    if (expanding.has(canonical)) unavailableExpansion();
    expanding.add(canonical);
    if (expanded.size + expanding.size + request.subsumptions.length > maxTerminologyLookups)
      throw new SearchError("Terminology exceeds request lookup limit", 422);
    const { url, version } = splitCanonicalRef(canonical);
    const vs = await read("ValueSet", url, version);
    const walk = expandValueSet(vs, budget);
    let step = walk.next();
    while (!step.done) step = walk.next(await resolveSet(step.value));
    expanding.delete(canonical);
    expanded.set(canonical, step.value);
    return step.value;
  }
  for (const canonical of request.valueSets) valueSets.set(canonical, await resolveSet(canonical));
  const codeSystems = new Map<string, any>();
  for (const req of request.subsumptions) {
    const key = subsumptionKey(req);
    if (subsumptions.has(key)) continue;
    let cs = codeSystems.get(req.system);
    if (cs === undefined) {
      cs = await read("CodeSystem", req.system);
      codeSystems.set(req.system, cs);
    }
    subsumptions.set(key, extractSubsumptionMembers(cs, req.direction, req.system, req.code, budget));
  }
  return { valueSets, subsumptions };
}
