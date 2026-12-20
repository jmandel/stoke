import { parseSubsumptionRef, parseValueSetRef, subsumptionKey, terminologySource, TerminologyBudget, type CodeMember, type ResolvedTerminology, type SubsumptionRequest, type TerminologyRequest } from "./search/terminology";
import { parseProjection } from "./search/projection";
import { presentException, systemTokenExists, taskTerms } from "./search/task-terms";
import { hasTrigram, listingComparison, listingPredicate, listingSort, listingToken, summaryHits, summaryListing } from "./search/task-list";
import { parseFilter } from "./filter-parser";
import type { Expr } from "./filter-parser";
import type { FilterExtension } from "./search/filter-profile";
import { actionState, repetition, scalarTypes, type Repetition } from "./metadata/composite";
import type { Parameter } from "./metadata";
import { containedCompositeStride, containedEnabled, parametersFor, usesOrdinaryCompositeTerms } from "./metadata";
import { compareDate, compareLastUpdated, rangeEnd, rangeStart, temporalCodes } from "./search/date";
import { compareNumber } from "./search/number";
import { compareNear } from "./search/near";
import { phoneticTokens } from "./search/phonetic";
import { compareQuantity, quantityOrder } from "./search/quantity";
import { practitionerCompartmentParams, type CompartmentScope } from "./search/compartment";
import { childParam, childParams } from "../childSearch";
import r4 from "./wire/r4.json";

import { disallowsTokenSystem, expressionTypes, hasNarrative, addIncludes, isCanonical, isCanonicalDefinition, isCanonicalReference, isIdentifierToken, supportsTokenText, localBasePrefix, localReference, stripLocalBase, SearchError, TraversalBudget, type IncludeRule } from "./search/traversal";
export { SearchError } from "./search/traversal";
const kinds = new Set<string>(r4.resources);
export type SearchIndexes = { terminology?: ResolvedTerminology; collectTerminology?: boolean; base?: string; now?: Date; foldedStrings?: boolean; datedText?: boolean; textMonths?: boolean; taskText?: boolean; taskTextTags?: boolean; textReferences?: boolean; indexedPageTitles?: boolean; pageReferences?: boolean; referenceEdges?: boolean; communicationLinks?: boolean; taskOrders?: boolean; taskTextOrders?: boolean; taskSpaces?: boolean; taskUpdated?: boolean };
export type ChainHop = { source: string; code: string; target: string };
export type BareReferenceGroup = { targets: readonly string[]; ids: string[] };
export const maxBareReferenceProbes = 4096;
type BareReferenceTracker = {
  groups: Map<string, { targets: readonly string[]; ids: Set<string> }>;
  seen: Set<string>;
};
type TerminologyTracker = {
  valueSets: Set<string>;
  subsumptions: Map<string, SubsumptionRequest>;
  budget: TerminologyBudget;
  collect: boolean;
};
type ContainedScope = {
  kind: string;
  parentKey: string;
  occ: string;
  childId: string;
};
type Bind = ((v: string) => string) & { terminology?: ResolvedTerminology; terminologyRequests?: TerminologyTracker; base?: string; now?: Date; baseSlot?: () => string; foldedStrings?: boolean; taskSpaces?: boolean; taskUpdated?: boolean; budget: TraversalBudget; noSpend?: boolean; ancestorBytes?: number; chainHops?: Map<string, ChainHop>; bareReferences?: BareReferenceTracker; datedText?: boolean; taskText?: boolean; textReferences?: boolean; referenceEdges?: boolean; communicationLinks?: boolean };

function fold(expr: string, bind: Pick<Bind, "foldedStrings">) {
  return bind.foldedStrings ? `public.fold_string(${expr})` : `lower(${expr})`;
}

// Split alternatives and token components before unescaping FHIR delimiters.
function alternatives(value: string, splitCommas = true, maxParts = 2, separator = "|") {
  const rows = [[""]];
  for (let i = 0; i < value.length; i++) {
    const row = rows.at(-1)!;
    if (splitCommas && value[i] === ",") rows.push([""]);
    else if (value[i] === separator) row.push("");
    else {
      // A composite's token components are split and unescaped in a second pass.
      if (separator === "$" && value[i] === "\\") row[row.length - 1] += "\\";
      if (value[i] === "\\" && !["\\", ",", "|", "$"].includes(value[++i]))
        throw new SearchError("Invalid search escape");
      row[row.length - 1] += value[i];
    }
  }
  if (
    rows.length > 1000 ||
    rows.some((row) => row.length > maxParts || !row.some(Boolean))
  )
    throw new SearchError("Invalid alternatives");
  return rows;
}

// Split composite alternatives (comma OR), component tuples ($), and pipe
// sub-parts (|) in a single pass before unescaping FHIR delimiters (\, \| \$ \\).
function compositeAlternatives(value: string, comps: readonly Parameter[]): string[][][] {
  const rows: string[][][] = [[[""]]];
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    const row = rows.at(-1)!;
    if (ch === ",") rows.push([[""]]);
    else if (ch === "$") row.push([""]);
    else if (ch === "|") row.at(-1)!.push("");
    else if (ch === "\\") {
      const next = value[++i];
      if (!["\\", ",", "|", "$"].includes(next))
        throw new SearchError("Invalid search escape");
      const parts = row.at(-1)!;
      parts[parts.length - 1] += next;
    } else {
      const parts = row.at(-1)!;
      parts[parts.length - 1] += ch;
    }
  }
  if (rows.length > 1000) throw new SearchError("Too many composite alternatives");
  for (const row of rows) {
    if (row.length !== comps.length)
      throw new SearchError(`Expected ${comps.length} composite components separated by $`);
    for (let j = 0; j < row.length; j++) {
      const parts = row[j];
      const maxParts = comps[j].type === "quantity" ? 3 : 2;
      if (parts.length > maxParts || !parts.some(Boolean))
        throw new SearchError("Invalid composite component value");
    }
  }
  return rows;
}

// In C collation the byte after '/' is '0'. These bounds identify the
// exact history prefix and allow a range scan behind row-level security.
// Only oversized values need a separate literal prefix check.
function versionedReference(alias: string, target: string) {
  const value = alias + ".value";
  const prefix = `(${target} || '/_history/')`;
  return `(${alias}.code not in ('_content','_text')
    and ${value} like '%/!_history/%' escape '!'
    and ((octet_length(${value})<=512 and ${value} collate "C" >= ${prefix}
      and ${value} collate "C" < (${target} || '/_history0'))
      or (octet_length(${value})>512 and starts_with(${value},${prefix}))))`;
}

// Only fields retained by the corresponding projection can replace an
// ordinary reference probe. Author is multi-valued and only in page rows.
function textRef(code: string) {
  return code === "sender" || code === "subject";
}

const primitiveDateTypes = new Set(["date", "dateTime", "instant"]);
const dateChoiceTypes = new Set(["date", "dateTime", "instant", "Period", "Timing"]);

function isPrimitiveDate(kind: string, p: Parameter) {
  if (p.type !== "date") return false;
  const types = expressionTypes(p.expression, kind).filter((t) => dateChoiceTypes.has(t));
  return types.length > 0 && types.every((t) => primitiveDateTypes.has(t));
}

function isDateInterval(kind: string, p: Parameter) {
  return p.type === "date" && !isPrimitiveDate(kind, p);
}

// The first pass only collects terminology requests. Direct callers of
// plan() cannot execute a negated comparison with unresolved members.
function terminologySql(
  alias: string, name: string, kind: string, p: Parameter,
  choices: string[][], modifier: string, bind: Bind,
  contained?: ContainedScope
) {
  const source = terminologySource(kind, p);
  const tracker = bind.terminologyRequests;
  if (!source || !tracker || (!tracker.collect && !bind.terminology))
    throw new SearchError("Unsupported terminology comparison");
  const negate = modifier === "not-in";
  const members: CodeMember[] = [];
  for (const parts of choices) {
    let resolved: readonly CodeMember[] | undefined;
    if (modifier === "above" || modifier === "below") {
      const req = parseSubsumptionRef(parts, modifier);
      const key = subsumptionKey(req);
      tracker.subsumptions.set(key, req);
      resolved = bind.terminology?.subsumptions.get(key);
    } else {
      const ref = parseValueSetRef(parts);
      tracker.valueSets.add(ref);
      resolved = bind.terminology?.valueSets.get(ref);
    }
    if (!tracker.collect) {
      if (!resolved) throw new SearchError("Terminology unavailable", 422);
      // Limit repeated bindings as well as distinct expansions.
      tracker.budget.charge(resolved.length);
      for (const member of resolved) {
        if (source === "coding" || member.system === source) members.push(member);
      }
    }
  }
  if (!members.length) return negate ? "true" : "false";
  const field = bind(contained ? `@c:${contained.kind}:${name}` : name);
  const payload = bind(tracker.budget.serialize(members));
  const exists = `exists(select from term t
    join jsonb_to_recordset(${payload}::text::jsonb) as m(system text, code text)
      on t.folded_digest=md5(lower(m.code))::uuid and t.value=m.code
      ${source === "coding" ? "and t.system=m.system" : ""}
    where t.key=${contained ? contained.parentKey : `${alias}.key`}${contained ? ` and t.occurrence=${contained.occ}` : ""} and t.code=${field})`;
  return negate ? `not ${exists}` : exists;
}

export function dateIndexMode(kind: string, p: Parameter): boolean | "interval" {
  if (!temporalCodes.includes(p.code)) return false;
  return isPrimitiveDate(kind, p) ? true : "interval";
}

function pathBelow(col: string, v: string, bind: Bind) {
  if (/[?#]/.test(v)) {
    const key = bind(v);
    return `(${col}=${key})`;
  }
  const prefix = bind(v);
  return v.endsWith("/")
    ? `starts_with(${col},${prefix})`
    : `(${col}=${prefix} or starts_with(${col},${prefix}||'/'))`;
}

function isRelativeUriPath(value: string) {
  return (
    Boolean(value) &&
    !/^[a-z][a-z0-9+.-]*:/i.test(value) &&
    !value.startsWith("//") &&
    !/\s/.test(value)
  );
}

function pathAncestors(v: string, bind: Bind, allowRelative: boolean) {
  const isHier = isHierarchicalUrl(v);
  if (!isHier && !(allowRelative && isRelativeUriPath(v)))
    throw new SearchError("URI :above requires a hierarchical URL");
  const schemeEnd = v.indexOf("://");
  const pathEnd = v.search(/[?#]/);
  const limit = pathEnd < 0 ? v.length : pathEnd;
  const start = isHier ? v.indexOf("/", schemeEnd + 3) : 0;
  // A short path with many separators can expand quadratically. Bound the
  // aggregate UTF-8 size of prefixes across all :above comparisons in a plan.
  const out = new Set<string>();
  function add(prefix: string) {
    if (out.has(prefix)) return;
    bind.ancestorBytes = (bind.ancestorBytes ?? 0) + Buffer.byteLength(prefix);
    if (bind.ancestorBytes > 1024 * 1024) throw new SearchError("URI ancestor expansion exceeds 1 MiB", 422);
    out.add(prefix);
  }
  add(v);
  if (start >= 0) {
    for (let i = start; i < limit; i++) {
      if (v[i] !== "/") continue;
      if (i > 0) add(v.slice(0, i));
      add(v.slice(0, i + 1));
    }
  }
  return [...out];
}

function pathAbove(v: string, bind: Bind, allowRelative = false, alias = "t") {
  const ancestors = pathAncestors(v, bind, allowRelative);
  const list = bind(JSON.stringify(ancestors));
  return `(${alias}.folded_digest is not null
    and ${alias}.folded_digest=any(array(select md5(lower(a.val))::uuid from jsonb_array_elements_text(${list}::text::jsonb) as a(val)))
    and ${alias}.value=any(array(select a.val from jsonb_array_elements_text(${list}::text::jsonb) as a(val))))`;
}

function versionBelow(col: string, ver: string, bind: Bind) {
  const prefix = bind(ver);
  return ver.endsWith(".")
    ? `starts_with(${col},${prefix})`
    : `(${col}=${prefix} or starts_with(${col},${prefix}||'.'))`;
}

function parseCanonical(parts: string[]): { base: string; ver?: string; frag: string } {
  if (parts.length > 2) throw new SearchError("Invalid canonical");
  const [rawBase, rawVer] = parts;
  if (!rawBase || rawVer === "") throw new SearchError("Invalid canonical");
  if (rawVer !== undefined) {
    if (rawBase.includes("#")) throw new SearchError("Invalid canonical");
    const hash = rawVer.indexOf("#");
    if (hash < 0) return { base: rawBase, ver: rawVer, frag: "" };
    const ver = rawVer.slice(0, hash);
    const frag = rawVer.slice(hash);
    if (!ver || frag.length <= 1 || frag.indexOf("#", 1) >= 0)
      throw new SearchError("Invalid canonical");
    return { base: rawBase, ver, frag };
  }
  const hash = rawBase.indexOf("#");
  if (hash < 0) return { base: rawBase, frag: "" };
  const base = rawBase.slice(0, hash);
  const frag = rawBase.slice(hash);
  if (frag.length <= 1 || frag.indexOf("#", 1) >= 0)
    throw new SearchError("Invalid canonical");
  return { base, frag };
}

function isHierarchicalUrl(value: string) {
  return /^[a-z][a-z0-9+.-]*:\/\/[^/?#\s]+(?:[/?#][^\s]*)?$/i.test(value);
}

function predicate(
  kind: string,
  p: Parameter,
  mod: string,
  parts: string[],
  field: string,
  bind: Bind,
  onTag?: (tags: string[]) => void,
  tAlias = "t",
  useIndexedDate = true,
  containedKind?: string
) {
  const equality = (key: string) => `${tAlias}.folded_digest=md5(lower(${key}))::uuid and ${tAlias}.value=${key}`;
  const exact = (v: string) => equality(bind(v));
  const [v] = parts;
  if (p.type === "token")
    return tokenMatch(p, parts, bind, true)(`${tAlias}.value`, `${tAlias}.system`, `${tAlias}.folded_digest`);
  if (isCanonical(p.expression) || isCanonicalReference(p)) {
    const { base, ver, frag } = parseCanonical(parts);
    const tNoFrag = `split_part(${tAlias}.value,'#',1)`;
    const tBase = `split_part(${tNoFrag},'|',1)`;
    // Search escaping is gone in stored values. A version may itself contain a pipe.
    const tVer = `substring(${tNoFrag} from nullif(strpos(${tNoFrag},'|'),0)+1)`;
    const tFrag = `(case when strpos(${tAlias}.value,'#')>0 then substring(${tAlias}.value from strpos(${tAlias}.value,'#')) else '' end)`;
    const fragCheck = () => (frag ? `${tFrag}=${bind(frag)}` : `${tFrag}=''`);
    if (mod === "below") {
      // Canonical reference/profile :below matches versions of that exact canonical identity only (not URL descendants).
      if (ver) return `(${tBase}=${bind(base)} and ${fragCheck()} and ${versionBelow(tVer, ver, bind)})`;
      return `(${tBase}=${bind(base)} and ${fragCheck()})`;
    }
    if (ver) return exact(base + "|" + ver + frag);
    return `(${tBase}=${bind(base)} and ${fragCheck()})`;
  }
  if (isCanonicalDefinition(kind, p)) {
    const { base, ver, frag } = parseCanonical(parts);
    if (!base) throw new SearchError("A canonical definition requires a URL");
    const targetUrl = base + frag;
    const verScope = containedKind && ver
      ? `v.key=${tAlias}.key and v.occurrence=${tAlias}.occurrence and v.code=${bind(`@c:${containedKind}:version`)}`
      : `v.key=${tAlias}.key and v.code='version'`;
    if (mod === "below") {
      if (ver)
        return `(${exact(targetUrl)} and exists(select from term v where ${verScope} and ${versionBelow("v.value", ver, bind)}))`;
      if (!isHierarchicalUrl(base))
        throw new SearchError("URI :below requires a hierarchical URL or a canonical |version");
      if (frag) return exact(targetUrl);
      return `(${pathBelow(`${tAlias}.value`, base, bind)} and strpos(${tAlias}.value,'#')=0)`;
    }
    if (mod === "above") {
      if (ver) throw new SearchError("URI :above does not support canonical |version");
      if (!isHierarchicalUrl(base))
        throw new SearchError("URI :above requires a hierarchical URL");
      if (frag) return exact(targetUrl);
      return pathAbove(base, bind, false, tAlias);
    }
    if (ver) {
      const boundVer = bind(ver);
      return `(${exact(targetUrl)} and exists(select from term v where ${verScope} and v.folded_digest=md5(lower(${boundVer}))::uuid and v.value=${boundVer}))`;
    }
    return exact(targetUrl);
  }
  if (p.type === "special" && p.code === "near") {
    return compareNear(parts, field, bind, tAlias);
  }
  if (p.type === "quantity") {
    const sql = compareQuantity(parts, field, bind, undefined, tAlias);
    if (!sql) throw new SearchError("Invalid quantity comparison");
    return sql;
  }
  if (parts.length !== 1) throw new SearchError("Unexpected token system");
  switch (p.type) {
    case "string":
      if (p.code === "phonetic") {
        const tokens = phoneticTokens(v);
        if (!tokens.length) return "false";
        const matchTok = (tok: string, colAlias: string) => {
          const slot = bind(tok);
          if (mod === "exact")
            return `${colAlias}.folded_digest=md5(lower(${slot}))::uuid and ${colAlias}.value=${slot}`;
          if (mod === "contains") return `strpos(${colAlias}.value,${slot})>0`;
          return `starts_with(${colAlias}.value,${slot})`;
        };
        if (tokens.length === 1) return matchTok(tokens[0], tAlias);
        return `(${matchTok(tokens[0], tAlias)} and ${tokens
          .slice(1)
          .map(
            (tok) =>
              `exists(select from term t2 where t2.key=${tAlias}.key${containedKind ? ` and t2.occurrence=${tAlias}.occurrence` : ""} and t2.code=${field} and ${matchTok(tok, "t2")})`
          )
          .join(" and ")})`;
      }
      if (mod === "exact") return exact(v);
      if (mod === "contains")
        return `strpos(${fold(`${tAlias}.value`, bind)},${fold(bind(v), bind)})>0`;
      return `starts_with(${fold(`${tAlias}.value`, bind)},${fold(bind(v), bind)})`;
    case "reference": {
      const local = stripLocalBase(v, bind.base);
      const raw = local ?? v;
      if (!local && /^[a-z][a-z0-9+.-]*:\S+$/i.test(raw)) return exact(raw);
      const ref =
        /^(?:([A-Z][A-Za-z]+)\/)?([A-Za-z0-9.-]{1,64})(?:\/_history\/([A-Za-z0-9.-]{1,64}))?$/.exec(
          raw
        );
      if (
        !ref ||
        (ref[1] &&
          (!kinds.has(ref[1]) || (p.target && !p.target.includes(ref[1]))))
      )
        throw new SearchError("Invalid reference target");
      if (ref[3]) {
        if (!ref[1]) throw new SearchError("Expected typed reference");
        if (!bind.base) return exact(raw);
        return `((${exact(raw)}) or (${exact(bind.base + raw)}))`;
      }
      if (!ref[1]) {
        // A path segment alone can also match a subroute on the same
        // server. Require a complete, valid reference to an allowed type.
        const id = bind(raw);
        const targetList =
          !p.target?.length || p.target.includes("Resource") ? r4.resources : p.target;
        if (targetList.length > 1 && bind.bareReferences) {
          const tracker = bind.bareReferences;
          const groupKey = targetList === r4.resources ? "*" : targetList.join(",");
          let group = tracker.groups.get(groupKey);
          if (!group) {
            group = { targets: targetList, ids: new Set() };
            tracker.groups.set(groupKey, group);
          }
          if (!group.ids.has(raw)) {
            let added = 0;
            for (const t of targetList) {
              if (!tracker.seen.has(t + "/" + raw)) added++;
            }
            if (tracker.seen.size + added > maxBareReferenceProbes)
              throw new SearchError(
                "Untyped reference search exceeds target lookup budget; specify Type/id or a :Type modifier",
                422
              );
            for (const t of targetList) tracker.seen.add(t + "/" + raw);
            group.ids.add(raw);
          }
        }
        const types = bind(targetList.join(","));
        const match = (path: string) =>
          `(split_part(${path},'/',2)=${id} and split_part(${path},'/',1)=any(string_to_array(${types},','))
            and ${path} ~ '^[A-Z][A-Za-z]+/[A-Za-z0-9.-]{1,64}(/_history/[A-Za-z0-9.-]{1,64})?$')`;
        const relative = match(`${tAlias}.value`);
        if (!bind.base) return relative;
        return `(${relative} or (starts_with(${tAlias}.value,${bind.baseSlot!()}) and ${match(`substring(${tAlias}.value from ${bind.base.length + 1})`)}))`;
      }
      const key = bind(raw);
      const relMatch = `((${equality(key)}) or ${versionedReference(tAlias, key)})`;
      if (!bind.base) {
        onTag?.([`${field}::text || '=' || ${key}::text`]);
        return relMatch;
      }
      const abs = bind.base + raw;
      const absKey = bind(abs);
      if (Buffer.byteLength(abs) <= 256)
        onTag?.([
          `${field}::text || '=' || ${key}::text`,
          `${field}::text || '=' || ${absKey}::text`,
        ]);
      return `(${relMatch} or (${equality(absKey)}) or ${versionedReference(tAlias, absKey)})`;
    }
    case "uri": {
      const allowRelative = p.code === "from-template";
      if (mod === "below") {
        if (!isHierarchicalUrl(v) && !(allowRelative && isRelativeUriPath(v)))
          throw new SearchError("URI :below requires a hierarchical URL");
        return pathBelow(`${tAlias}.value`, v, bind);
      }
      if (mod === "above") return pathAbove(v, bind, allowRelative, tAlias);
      return exact(v);
    }
    case "number": {
      const sql = compareNumber(v, field, bind, false, false, tAlias);
      if (!sql) throw new SearchError("Invalid numeric comparison");
      return sql;
    }
    case "date": {
      const sql = compareDate(
        v,
        field,
        bind,
        useIndexedDate ? dateIndexMode(kind, p) : false,
        false,
        bind.now,
        tAlias
      );
      if (!sql) throw new SearchError("Invalid date comparison");
      return sql;
    }
    default:
      throw new SearchError("Unsupported search type");
  }
}

// Both grammars traverse only local, visible resources. Each edge gets
// its own alias so even repeated paths through the same kind stay correlated.
function nextAlias(alias: string, bind: Bind) {
  const depth = alias === "r" ? 0 : Number(alias.slice(1));
  if (!bind.noSpend) bind.budget.spend(depth + 1);
  return "r" + (depth + 1);
}

// Keep independently enumerable matches as key sets until their point
// of use. An OR of indexed probes can then drive one semi-join instead of
// testing separate membership conditions on every visible resource.
type DatedText = { exact: string; recent?: string; candidates: string; recheck?: string };
type KeySet = {
  keys: string;
  // A disjunction of validated logical reference targets on one resource.
  referenceTags?: string[];
  senderOnly?: boolean;
  dated?: DatedText;
  text?: {
    tagged?: (tags: string[], choices: string[]) => DatedText;
    test: (key: string) => string;
    incoming?: {
      documents: string;
      children: (key: string) => string;
      parents: (keys: string) => string;
    };
  };
};
type Predicate = string | KeySet;
type PageReference = { code: string; keys: string; referenceTags?: string[] };

function intersect(sets: KeySet[]): KeySet {
  const intersection = (items: KeySet[]) => items.map(p => `(${p.keys})`).join(" intersect ");
  const drivers = sets.filter(p => !p.text);
  const posting = sets.find(p => p.text);
  if (!posting?.text || drivers.length !== sets.length - 1)
    return { keys: intersection(sets) };

  // GIN can intersect all required tags and one disjunction on the
  // same resource. Keep further OR groups as independent intersections.
  // Never distribute conditions through a hop or negation.
  if (posting.text.tagged) {
    const tags: string[] = [], rest: KeySet[] = [];
    let choices: string[] = [];
    for (const driver of drivers) {
      const group = driver.referenceTags;
      if (group?.length === 1) tags.push(group[0]);
      else if (group && !choices.length) choices = group;
      else rest.push(driver);
    }
    if (tags.length || choices.length) {
      const taggedDates = posting.text.tagged(tags, choices);
      const keys = `select hit_key collate "C" from ${taggedDates.exact}`;
      if (!rest.length) return { keys, dated: taggedDates };
      return { keys: intersection([{ keys }, ...rest]) };
    }
  }

  // A small visible set can probe the text index by key. Multiple text
  // predicates and deeper reverse chains keep the general intersection.
  const keyBudget = 256, edgeBudget = 1024;
  const { test, incoming } = posting.text;
  const seeds = `with seeds(key) as materialized (${intersection(drivers)}),
    budget as materialized (select count(*) <= ${keyBudget} as small from seeds)`;
  if (!incoming) return { keys: `${seeds}
    select s.key from seeds s where (select small from budget) and ${test("s.key")}
    union all
    select wide.key from (select key from seeds intersect (${posting.keys})) wide
      where not (select small from budget)` };

  // For one reverse hop, compare the number of incoming references with
  // the number of matching documents before walking the larger side.
  // PostgreSQL fills each CTE on demand. OFFSET reads at most one past
  // the budget, then at most one past the posting size on overflow.
  // Every arm sees the same snapshot and authorized references.
  return { keys: `${seeds},
    candidates as materialized (
      select s.key, edge.key as doc from (select distinct key from seeds) s
      cross join lateral (${incoming.children("s.key")}) edge where (select small from budget)
    ),
    documents(doc) as materialized (${incoming.documents}),
    strategy as materialized (
      select case when not small then 'parents'
        when not exists (select from candidates offset ${edgeBudget}) then 'probe'
        when not exists (select from candidates offset (select count(*) from documents)) then 'children'
        else 'parents' end as mode from budget
    )
    select c.key from candidates c where (select mode='probe' from strategy) and ${test("c.doc")}
    union all
    select c.key from candidates c where (select mode='children' from strategy)
      and c.doc in (select doc from documents)
    union all
    select wide.key from (select key from seeds intersect (${incoming.parents("select doc from documents")})) wide
      where (select mode='parents' from strategy)` };
}
function conditionFor(alias: string, predicate: Predicate) {
  return typeof predicate === "string" ? predicate : `${alias}.key in (${predicate.keys})`;
}
function combine(alias: string, op: "and" | "or", predicates: Predicate[]): Predicate {
  if (predicates.length === 1) return predicates[0];
  const sets = predicates.filter(p => typeof p !== "string");
  const rows = predicates.filter(p => typeof p === "string");
  if (sets.length) {
    const keys = sets.length === 1 ? sets[0] : op === "and" ? intersect(sets) :
      {
        keys: sets.map(p => `(${p.keys})`).join(" union all "),
        senderOnly: sets.every(p => p.senderOnly),
        referenceTags: sets.every(p => p.referenceTags) ? sets.flatMap(p => p.referenceTags!) : undefined,
      };
    if (!rows.length) return keys;
    rows.push(conditionFor(alias, keys));
  }
  return "(" + rows.join(" " + op + " ") + ")";
}

// Collect only adjacent uses of the same connective. A scalar test between
// two key sets should not prevent a single intersection at this level.
function operands(node: Expr, op: "and" | "or"): Expr[] {
  return node.op === op ? [...operands(node.left, op), ...operands(node.right, op)] : [node];
}
type Condition = (kind: string, alias: string) => Predicate;
// Both relations apply the active generation and reader policy. Switching
// storage changes neither the value test nor the alias at which it runs.
function referenceRows({ code, type }: Parameter, bind: Bind) {
  return bind.referenceEdges && type === "reference" && (code === "part-of" || code === "sender")
    ? "public.reference_edge" : "term";
}

function forward(source: string, p: Parameter, target: string | undefined, leaf: string,
  alias: string, bind: Bind, compile: Condition) {
  if (!localReference(p))
    throw new SearchError("Unsupported chain");
  if (!target) {
    if (!p.target?.length) throw new SearchError("Expected unambiguous chain target");
    // Infer only from advertised indexes. Never choose between two possible
    // targets by inspecting the data (which may be hidden from this reader).
    const choices = p.target.length === 1 ? p.target :
      p.target.filter(kind => leaf === "_text" ? hasNarrative(kind) :
        communicationText(leaf) ? kind === "Communication" : parametersFor(kind).some(x => x.code === leaf));
    if (choices.length !== 1) throw new SearchError("Expected unambiguous chain target");
    target = choices[0];
  }
  if (!kinds.has(target) || (p.target?.length && !p.target.includes(target)))
    throw new SearchError("Invalid chain target");
  bind.chainHops?.set(`${source}|${p.code}|${target}`, { source, code: p.code, target });
  const field = bind(p.code), targetKind = bind(target);
  const child = nextAlias(alias, bind);
  const condition = conditionFor(child, compile(target, child));
  // Resolve the authorized target set once per hop. Joining references by
  // split_part(value) alone scans the entire edge field for a rare name.
  // Exact and pinned edges use separate indexes against the same targets.
  const targets = bind.base
    ? `select v.ref as key,md5(lower(v.ref))::uuid as digest from resource ${child}
       cross join lateral (values (${child}.key), (${bind.baseSlot!()}::text || ${child}.key)) v(ref)
       where ${child}.kind=${targetKind} and not ${child}.deleted and ${condition}`
    : `select ${child}.key,md5(lower(${child}.key))::uuid as digest from resource ${child}
       where ${child}.kind=${targetKind} and not ${child}.deleted and ${condition}`;
  return { keys: `with targets as materialized (${targets})
  select ref.key from targets t join ${referenceRows(p, bind)} ref
    on ref.folded_digest=t.digest and ref.value=t.key where ref.code=${field}
  union all
  select ref.key from targets t join ${referenceRows(p, bind)} ref
    on ${versionedReference("ref", "t.key")}
    where ref.code=${field}` };
}

// Linear CTE chain compiler used when contained search is enabled in the build.
// Evaluates each hop's standalone (s_i) and contained (c_i) sets once in bottom-up
// order so SQL length and parameter count remain strictly O(hops) instead of O(2^hops).
function forwardChain(
  startKind: string,
  startParam: Parameter,
  firstTarget: string | undefined,
  restCode: string,
  value: string,
  alias: string,
  bind: Bind,
  fromContained?: ContainedScope
): Predicate {
  type Step = { source: string; param: Parameter; target: string };
  const steps: Step[] = [];
  let curKind = startKind;
  let curParam = startParam;
  let curTarget = firstTarget;
  let remaining = restCode;
  let curDepth = alias === "r" ? 0 : Number(alias.slice(1));

  for (;;) {
    if (!localReference(curParam)) throw new SearchError("Unsupported chain");
    const nextChain = !remaining.startsWith("_has:")
      ? /^([\w-]+)(?::([A-Z]\w*))?\.(.+)$/.exec(remaining)
      : null;
    const leaf = remaining.split(/[.:]/, 1)[0];
    if (!curTarget) {
      if (!curParam.target?.length) throw new SearchError("Expected unambiguous chain target");
      const choices =
        curParam.target.length === 1
          ? curParam.target
          : curParam.target.filter((k) =>
              leaf === "_text"
                ? hasNarrative(k)
                : communicationText(leaf)
                ? k === "Communication"
                : parametersFor(k).some((x) => x.code === leaf)
            );
      if (choices.length !== 1) throw new SearchError("Expected unambiguous chain target");
      curTarget = choices[0];
    }
    if (!kinds.has(curTarget) || (curParam.target?.length && !curParam.target.includes(curTarget)))
      throw new SearchError("Invalid chain target");
    curDepth += 1;
    if (!bind.noSpend) bind.budget.spend(curDepth);
    if (!fromContained)
      bind.chainHops?.set(`${curKind}|${curParam.code}|${curTarget}`, {
        source: curKind,
        code: curParam.code,
        target: curTarget,
      });
    steps.push({ source: curKind, param: curParam, target: curTarget });
    if (!nextChain) break;
    const [nextName, nextMod, ...nextTail] = nextChain[1].split(":");
    const nextP = parametersFor(curTarget).find((x) => x.code === nextName);
    if (!nextP || nextTail.length || nextMod === "")
      throw new SearchError("Unsupported search parameter " + remaining);
    if (nextP.type === "composite") throw new SearchError("Unsupported composite");
    curKind = curTarget;
    curParam = nextP;
    curTarget = nextChain[2];
    remaining = nextChain[3];
  }

  const slotCache = new Map<string, string>();
  const slot = (s: string) => {
    let existing = slotCache.get(s);
    if (!existing) {
      existing = bind(s);
      slotCache.set(s, existing);
    }
    return existing;
  };

  const k = steps.length;
  const leafKind = steps[k - 1].target;
  const leafAlias = "r" + curDepth;
  const leafStandPred = conditionFor(leafAlias, filter(leafKind, remaining, value, bind, leafAlias));
  const leafCs: ContainedScope = {
    kind: leafKind,
    parentKey: `${leafAlias}.key`,
    occ: `${leafAlias}.occurrence`,
    childId: `${leafAlias}.value`,
  };
  const prevNoSpend = bind.noSpend;
  bind.noSpend = true;
  let leafContPred: string;
  try {
    leafContPred = conditionFor(
      leafAlias,
      filter(leafKind, remaining, value, bind, leafAlias, { contained: leafCs })
    );
  } finally {
    bind.noSpend = prevNoSpend;
  }

  const baseArms = [
    `select ${leafAlias}.key,null::integer as occ,null::text as cid from resource ${leafAlias} where ${leafAlias}.kind=${slot(leafKind)} and not ${leafAlias}.deleted and ${leafStandPred}`,
  ];
  if (leafContPred !== "false") {
    baseArms.push(
      `select ${leafAlias}.key,${leafAlias}.occurrence as occ,${leafAlias}.value as cid from term ${leafAlias} where ${leafAlias}.code=${slot("@contained:" + leafKind)} and ${leafContPred}`
    );
  }
  const ctes: string[] = [`n${k} as materialized (${baseArms.join(" union all ")})`];

  const baseCross = bind.base
    ? `cross join lateral (values (t.key),(${bind.baseSlot!()}::text||t.key)) v(ref)`
    : "";
  const tRef = bind.base ? "v.ref" : "t.key";

  for (let i = k - 1; i >= 1; i--) {
    const step = steps[i];
    const field = slot(step.param.code);
    const contField = slot(`@c:${step.source}:${step.param.code}`);
    const contMarker = slot(`@contained:${step.source}`);
    const codes = `(${field},${contField})`;
    const edges = [
      `select r.key,r.code,r.occurrence from n${i + 1} t ${baseCross} join term r on r.code in ${codes} and r.folded_digest=md5(lower(${tRef}))::uuid and r.value=${tRef} where t.occ is null`,
      `select r.key,r.code,r.occurrence from n${i + 1} t ${baseCross} join term r on r.code in ${codes} and ${versionedReference("r", tRef)} where t.occ is null`,
      `select r.key,r.code,r.occurrence from n${i + 1} t join term r on r.key=t.key and r.code in ${codes} and ((t.occ is not null and r.value='#'||t.cid) or (t.occ is null and r.code=${contField} and r.value='#'))`,
    ].join(" union all ");
    ctes.push(
      `n${i} as materialized (select distinct e.key,case when e.code=${field} then null else ch.occurrence end as occ,case when e.code=${field} then null else ch.value end as cid from (${edges}) e left join term ch on e.code=${contField} and ch.key=e.key and ch.occurrence=e.occurrence and ch.code=${contMarker} where (e.code=${field} and e.key>='${step.source}/' and e.key<'${step.source}0') or ch.value is not null)`
    );
  }

  const first = steps[0];
  if (fromContained) {
    const contField = slot(`@c:${first.source}:${first.param.code}`);
    return `exists(with ${ctes.join(",")} select 1 from term edge where edge.key=${fromContained.parentKey} and edge.occurrence=${fromContained.occ} and edge.code=${contField} and (exists(select from n1 t ${baseCross} where t.occ is null and ((edge.folded_digest=md5(lower(${tRef}))::uuid and edge.value=${tRef}) or ${versionedReference("edge", tRef)})) or exists(select from n1 t where t.key=edge.key and ((t.occ is not null and edge.value='#'||t.cid) or (t.occ is null and edge.value='#')))))`;
  }

  const refTable = referenceRows(first.param, bind);
  const field = slot(first.param.code);
  const topArms = [
    `select r.key from n1 t ${baseCross} join ${refTable} r on r.code=${field} and r.folded_digest=md5(lower(${tRef}))::uuid and r.value=${tRef} where t.occ is null`,
    `select r.key from n1 t ${baseCross} join ${refTable} r on r.code=${field} and ${versionedReference("r", tRef)} where t.occ is null`,
    `select r.key from n1 t join ${refTable} r on r.key=t.key and r.code=${field} and r.value='#'||t.cid where t.occ is not null`,
  ];
  return { keys: `with ${ctes.join(",")} ${topArms.join(" union all ")}` };
}

function reverseExists(kind: string, source: string, reference: string,
  alias: string, bind: Bind, compile: Condition) {
  const edge = parametersFor(source).find((p) => p.code === reference);
  if (
    !kinds.has(source) ||
    !edge || !localReference(edge) ||
    (edge.target && !edge.target.includes(kind))
  )
    throw new SearchError("Invalid reverse reference");
  const child = nextAlias(alias, bind);
  const inner = compile(source, child);
  // The source is an R4 kind checked against the registry above. Keep
  // its key range visible even in a generic prepared plan. Unknown bounds
  // make PostgreSQL estimate a tiny range and scan every source edge.
  const baseTooLong =
    !!bind.base &&
    (Buffer.byteLength(bind.base + kind + "/") + 64 > 256 ||
      Buffer.byteLength(bind.base + "HealthcareService/") + 64 > 256);
  const linked = bind.communicationLinks && !baseTooLong && source === "Communication" && reference === "part-of";
  const refCode = linked ? undefined : bind(reference), low = `'${source}/'`, high = `'${source}0'`;
  const edgeTest = (name: string) =>
    `${name}.code=${refCode} and ${name}.key>=${low} and ${name}.key<${high}`;
  const strip = (col: string) => relativeReferenceSql(col, bind);
  // The active reference posting is already a visible child. Its key and
  // scope have a composite FK to resource and the same RLS policy. Tombstones
  // have no terms. Bind every predicate to that posting's key, including
  // nested paths. In the C collation the byte following "/" is "0".
  const parents = (condition: string) => linked
    ? `select ${strip(`${child}.parent`)} collate "C" from public.communication_link ${child} where ${condition} offset 0`
    : source === "Task"
    ? `select split_part(${strip(`${child}.value`)},'/_history/',1) collate "C"
       from (${taskTerms([refCode!])}) ${child} where ${condition} offset 0`
    : `select split_part(${strip(`${child}.value`)},'/_history/',1) collate "C"
    from ${referenceRows(edge, bind)} ${child} where ${edgeTest(child)} and ${condition} offset 0`;
  // Only an entire disjunction of logical senders can replace a child
  // lookup. A pinned version, a mixed OR or a residual condition still
  // needs its original predicate on the same Communication key.
  const keys = linked && typeof inner !== "string" && inner.senderOnly && inner.referenceTags
    ? parents(`${child}.sender_tag in (${inner.referenceTags})`)
    : parents(conditionFor(child, inner));
  if (typeof inner === "string" || !inner.text || inner.text.incoming) return { keys };
  // Give each spelling its own index probe. With a correlated IN (key,
  // base || key) PostgreSQL can scan the entire RLS-protected link table
  // for every seed. Keep both paths on the same set of reference targets.
  const targets = (key: string) => bind.base
    ? `values (${key}),(${bind.baseSlot!()}::text||${key})`
    : `values (${key})`;
  // Separate exact and versioned references so the join can seek both indexes.
  return { keys, text: {
    test: inner.text.test,
    incoming: {
      documents: inner.keys,
      parents: (docs: string) => parents(`${child}.key in (${docs})`),
      children: (key: string) => linked
        ? `select candidate.key from (${targets(key)}) d(target)
          cross join lateral (
            select ref.key from public.communication_link ref where ref.parent=d.target offset 0
          ) candidate offset 0`
        : `select candidate.key from
        (select v.target,md5(lower(v.target))::uuid as digest from (${targets(key)}) v(target) offset 0) d
        cross join lateral (
          select ref.key from ${referenceRows(edge, bind)} ref where ${edgeTest("ref")}
            and ref.folded_digest=d.digest and ref.value=d.target
          union all
          select ref.key from ${referenceRows(edge, bind)} ref where ${edgeTest("ref")}
            and ${versionedReference("ref", "d.target")}
        ) candidate offset 0`,
    },
  } };
}

function reverse(kind: string, code: string, value: string, bind: Bind, alias: string) {
  const match = /^_has:([A-Z][A-Za-z]+):([\w-]+):(.+)$/.exec(code);
  if (!match) throw new SearchError("Invalid reverse chain");
  const [, source, reference, childCode] = match;
  return reverseExists(kind, source, reference, alias, bind, (type, child) => {
    if (code !== childParam) {
      const useSender = bind.communicationLinks && type === "Communication" && reference === "part-of" &&
        (childCode === "sender" || childCode.startsWith("sender:"));
      return filter(type, childCode, value, bind, child, { senderKeys: useSender });
    }
    if (alias !== "r") throw new SearchError("Nested hasChild is unsupported");
    try {
      return Array.from(childParams(value), ([name, raw]) =>
        conditionFor(child, filter(type, name, raw, bind, child))).join(" and ");
    } catch (error) {
      throw new SearchError((error as Error).message);
    }
  });
}

// Ordinary search and Boolean expressions use the same positional index.
// Narrow the narrative posting using positive, top-level Task predicates.
// The original filters still run on all hits, including context-only ones.
// One OR set and any number of required tags fit a single text_hits call.
// Never push just part of a disjunction, or a tag across a graph edge.
function taskTextTags(params: URLSearchParams, bind: Bind, base?: string) {
  const required: string[] = [];
  let choices: string[] = [];
  for (const [name, value] of params) {
    if (name !== "field" && name !== "tracker" && name !== "space") continue;
    const expanded = alternatives(value).map(([first, code]) => {
      if (name === "field") {
        if (code && Buffer.byteLength(code) <= 256 &&
            (first === "https://stoke.exe.xyz/fhir/field/workgroup" ||
             first === "https://stoke.exe.xyz/fhir/field/specification")) return [first + "|" + code];
      } else if (code === undefined) {
        const norm = stripLocalBase(first, base) ?? first;
        if (/^[A-Z][A-Za-z]+\/[A-Za-z0-9.-]{1,64}$/.test(norm)) {
          if (!base) return [name + "=" + norm];
          const abs = base + norm;
          if (Buffer.byteLength(abs) <= 256) return [name + "=" + norm, name + "=" + abs];
        }
      }
    });
    if (expanded.some((t) => !t)) continue;
    const flat = (expanded as string[][]).flat();
    if (flat.length === 1) required.push(flat[0]);
    else if (!choices.length) choices = [...new Set(flat)];
  }
  if (required.length || choices.length)
    return () => `,array[${required.map(bind)}]::text[],array[${choices.map(bind)}]::text[]`;
}

function communicationText(code: string): code is "payload-text" | "_content" {
  return code === "payload-text" || code === "_content";
}

// Return a key set so a text predicate can participate in nested joins,
// intersections and unions without being pulled out of its child scope.
function textPredicate(
  kind: string,
  code: "_text" | "_content" | "payload-text" | "issue-discovery",
  value: string,
  phrase: boolean,
  bind: Bind,
  tags?: string,
) {
  const discovery = code === "issue-discovery";
  if (discovery && kind !== "Task") throw new SearchError("issue-discovery requires Task");
  if (communicationText(code) && kind !== "Communication")
    throw new SearchError("Content search supports Communication only");
  if (code === "_text" && kind !== "Resource" && !hasNarrative(kind))
    throw new SearchError("Resource type has no narrative");
  if (!value.trim()) throw new SearchError("Expected search text");
  // Both posting sources omit oversized words. Silently dropping a word
  // from the submitted query could admit hits missing that constraint.
  if (Buffer.byteLength(value) > 2046 &&
      value.toLowerCase().split(/[^\p{L}\p{N}]+/u).some(word => Buffer.byteLength(word) > 2046))
    throw new SearchError("Search words must fit in 2046 bytes");
  if (code === "_content") {
    const needle = bind(value), quoted = bind(String(phrase));
    const keys = `select k collate "C" from public.content_keys(${needle},${quoted}::boolean) as hits(k)`;
    // When an author or another selective constraint drives the plan, look
    // up visible documents by key instead of collecting every matching key.
    const test = (key: string) => `exists(select from term t where t.key=${key} and t.code='@whole'
      and case when ${quoted}::boolean then exists (
        select from json_array_elements_text(public.content_fields(t.code,t.value)) f(s)
        where to_tsvector('simple',s) @@ phraseto_tsquery('simple',${needle}))
      else to_tsvector('simple',public.content_fields(t.code,t.value)) @@ plainto_tsquery('simple',${needle}) end
      offset 0)`;
    return { keys, dated: undefined, text: { test, tagged: undefined }, local: (alias: string) => test(alias + ".key") };
  }
  const field = bind(discovery ? "_text" : code === "payload-text" ? "_content" : code), needle = bind(value), quoted = bind(String(phrase));
  const words = `t.words @@ (case when ${quoted}::boolean then phraseto_tsquery('simple',${needle})
                                  else plainto_tsquery('simple',${needle}) end)`;
  if (kind === "Resource") {
    return {
      keys: `select t.key collate "C" from term t where t.code=${field} and ${words}`,
      local: (alias: string) => `exists(select from term t where t.key=${alias}.key and t.code=${field} and ${words})`,
    };
  }
  const resourceType = bind(kind);
  const args = `${field},${needle},${quoted},${resourceType}`;
  const datedSource = (extra = ""): DatedText => {
    const exact = `public.text_hits(${args}${extra})`;
    // The last two UTC months form a contiguous prefix of the visible
    // descending order, including future dates. A missing latest date
    // passes NULL to the strict lookup and forces the complete search.
    const recent = !phrase && kind === "Composition" && !extra
      ? `public.text_hits(${args},'{}'::text[],'{}'::text[],(
          select array[m,(m - interval '1 month')::date] from (
            select date_trunc('month',stamp at time zone 'UTC')::date m from composition_listing
            order by stamp desc nulls last,key limit 1
          ) newest))`
      : undefined;
    if (!phrase) return { exact, candidates: exact, recent };
    return {
      exact,
      candidates: `public.text_hits(${field},${needle},false,${resourceType}${extra})`,
      recheck: `exists(select from term t where t.key=r.key and t.code=${field}
        and ${words} offset 0)`,
    };
  };
  const hasDates = kind === "Communication" || kind === "Composition" ||
    (kind === "Task" && bind.taskText);
  const dated = bind.datedText && hasDates ? datedSource(tags) : undefined;
  const narrative = dated
    ? `select hit_key collate "C" from ${dated.exact}`
    : `select k collate "C" from public.narrative_keys(${args}) as keys(k)`;
  // A phrase cannot cross a field boundary. Only issue discovery expands
  // unquoted words to include its additional structured context.
  const keys = discovery && !phrase
    ? `(${narrative} union all select k collate "C" from public.issue_context_keys(${needle}) as context(k))`
    : narrative;
  // The bounded date probe must admit context-only matches too. Apply
  // the same word predicates as issue_context_keys to one visible issue.
  const contextCheck = (alias: string) => discovery && !phrase
    ? ` or exists(select from task_listing l
        where l.key=${alias}.key and l.slot=(select active from index_state) and not l.deleted
          and cardinality(public.discovery_words(${needle}))>1
          and public.issue_words(l.summary,l.workgroups,l.specifications) @> public.discovery_words(${needle})
          and public.discovery_words(l.summary) && public.discovery_words(${needle})
          and not (public.discovery_words(l.summary) @> public.discovery_words(${needle})) offset 0)`
    : "";
  return {
    keys,
    // The narrative date source alone does not cover context-only hits.
    dated: discovery && !phrase ? undefined : dated,
    text: discovery || !bind.datedText ? undefined : {
      tagged: kind !== "Task" && bind.textReferences && dated
        ? (tags: string[], choices: string[]) =>
            datedSource(`,array[${tags}]::text[],array[${choices}]::text[]`)
        : undefined,
      test: (key: string) => `exists(select from term t where t.key=${key} and t.code=${field}
        and split_part(t.key,'/',1)=${resourceType} and ${words} offset 0)`,
    },
    local: (alias: string) => `${alias}.kind=${resourceType} and (exists(select from term t
      where t.key=${alias}.key and t.code=${field} and ${words})${contextCheck(alias)})`,
  };
}

// A logical or business identifier normally names a small set. Keep its
// digest lookup and exact recheck available to the join planner instead of
// scanning every visible Task to test membership. Broad status predicates
// still benefit from the covering facet scan under a reverse edge.
function identifierLookup(code: string) {
  return code === "_id" || code === "identifier";
}

// Keep membership a Boolean test. With an underestimated common term,
// a semijoin can instead rescan the entire materialized set per outer key.
function taskMembership(alias: string, fields: string | string[], test: string, negate = false) {
  const list = Array.isArray(fields) ? fields : [fields];
  return `(${alias}.key in (select v.key from (${taskTerms(list)}) v
    where ${test})) is ${negate ? "not " : ""}true`;
}

// Complex FHIR datatypes (CodeableConcept, Coding, Identifier, Reference,
// HumanName, Quantity, Range, Timing) can be present without any searchable value. Those
// exceptions are recorded under code='@present' with value=param.code.
function complexPresence(kind: string, p: Parameter) {
  return p.type === "token"
    ? p.code !== "_id"
    : p.type === "reference"
    ? !isCanonical(p.expression)
    : p.type === "string"
    ? p.code === "phonetic" || expressionTypes(p.expression, kind).some((t) => t === "HumanName" || t === "Address")
    : p.type === "number"
    ? expressionTypes(p.expression, kind).includes("Range")
    : p.type === "special" || p.type === "quantity"
    ? true
    : isDateInterval(kind, p);
}

function relativeReferenceSql(value: string, bind: Bind) {
  if (!bind.base) return value;
  const prefix = bind.baseSlot!();
  return `(case when starts_with(${value},${prefix}) then substring(${value} from length(${prefix}) + 1) else ${value} end)`;
}

// List.item alone loses entry.deleted. Read the selected current revisions
// under RLS, once per candidate set. Membership never grants target access.
function listMembership(value: string, bind: Bind): KeySet {
  const ids = value.split(",");
  if (ids.length > 1000 || ids.some(id => !/^[A-Za-z0-9.-]{1,64}$/.test(id)))
    throw new SearchError("Invalid _list identifier");
  bind.budget.spend(1);
  const keys = bind(JSON.stringify([...new Set(ids)].map(id => "List/" + id)));
  const ref = relativeReferenceSql("(entry.item->>'reference')", bind);
  // Extract each live reference once. Deduplicate before target lookup so
  // even a short list can drive indexed probes instead of a full type scan.
  return {
    keys: `select distinct (case when strpos(x.ref,'/_history/')>0
        then regexp_replace(x.ref, '/_history/[A-Za-z0-9.-]{1,64}$', '') else x.ref end) collate "C"
      from resource l join revision v on v.key=l.key and v.version=l.current_version
      cross join lateral (
        select ${ref} as ref
        from json_to_recordset(v.body::json->'entry') entry(item json, deleted boolean)
        where entry.deleted is not true offset 0
      ) x
      where l.key = any(array(select jsonb_array_elements_text(${keys}::text::jsonb) collate "C"))
        and l.kind='List' and not l.deleted`,
  };
}

// Token tests over one component. System-only Codings have no searchable
// code. They carry the same occurrence as the regular terms for this field.
function componentToken(alias: string, field: string, p: Parameter, parts: string[], bind: Bind,
  op: "exact" | "eq" | "ne") {
  const token = tokenMatch(p, parts, bind, op === "exact");
  const compare = token(alias+".value", alias+".system", alias+".folded_digest");
  const ordinary = `(${alias}.code=${field} and ${op === "ne" ? "not " : ""}(${compare}))`;
  const systemOnly = parts.length === 2 && !parts[1];
  if (!systemOnly && op !== "ne") return ordinary;
  const test = systemOnly ? compare : "false";
  return `(${ordinary} or (${alias}.code='@system' and ${alias}.value=${field}
    and ${op === "ne" ? "not " : ""}(${test})))`;
}

function composite(
  kind: string,
  p: Parameter,
  value: string,
  bind: Bind,
  alias: string,
  contained?: ContainedScope
) {
  if (!value) return "true";
  const installed = parametersFor(kind);
  const resolved = p.component?.map((c) => installed.find((x) => x.url === c.definition));
  if (
    !resolved ||
    resolved.length < 2 ||
    resolved.some((c) => !c || !scalarTypes.has(c.type))
  )
    throw new SearchError("Unsupported composite");
  const comps = resolved as Parameter[];
  const useOrdinary = !contained && usesOrdinaryCompositeTerms(kind, p, comps);

  // Preserve exact Composition.action-owner-state syntax & join semantics.
  if (p.url === actionState.url) {
    const [left, right] = comps;
    const a = bind(contained ? `@cc:${contained.kind}:${p.code}:0` : left.code),
      b = bind(contained ? `@cc:${contained.kind}:${p.code}:1` : right.code);
    const conditions = alternatives(value, true, 2, "$").map((pair) => {
      const [first, second] = pair;
      const owner = stripLocalBase(first, bind.base) ?? first;
      if (
        !/^(?:Practitioner\/[a-zA-Z0-9.-]{1,64}|[a-zA-Z0-9.-]{1,64})$/.test(owner) ||
        !["true", "false"].includes(second)
      )
        throw new SearchError("Expected Practitioner/id$true or Practitioner/id$false");
      return `((t0.code=${a} and (${predicate(kind, left, "", [owner], a, bind, undefined, "t0", !contained, contained?.kind)})) and ${
        contained
          ? `(${tokenMatch(right, [second], bind, true)("t1.value", "t1.system", "t1.folded_digest")})`
          : componentToken("t1", b, right, [second], bind, "exact")
      })`;
    });
    const scopeCheck = contained
      ? `t0.key=${contained.parentKey} and (t0.occurrence / ${containedCompositeStride})=${contained.occ}`
      : `t0.key=${alias}.key`;
    return `exists(select from term t0 join term t1 on t1.key=t0.key and t1.occurrence=t0.occurrence
      where ${scopeCheck} and t0.code=${a} and t1.code=${b} and (${conditions.join(" or ")}))`;
  }

  const tuples = compositeAlternatives(value, comps);
  const compMeta = comps.map((compParam, j) => {
    const tAlias = `t${j}`;
    const storedCode = contained
      ? `@cc:${contained.kind}:${p.code}:${j}`
      : useOrdinary
      ? compParam.code
      : `@comp:${p.code}:${j}`;
    const field = bind(storedCode);
    const needsSys =
      compParam.type === "token" &&
      tuples.some((row) => row[j].length === 2 && !row[j][1]);
    const sysField =
      needsSys && !useOrdinary
        ? bind(contained ? `@cc-sys:${contained.kind}:${p.code}:${j}` : `@comp-sys:${p.code}:${j}`)
        : undefined;
    const fromTable =
      useOrdinary ? referenceRows(compParam, bind) : "term";
    const codeGuard = !needsSys
      ? `${tAlias}.code=${field}`
      : useOrdinary
      ? `${tAlias}.code in (${field},'@system')`
      : `${tAlias}.code in (${field},${sysField})`;
    return { compParam, tAlias, field, needsSys, sysField, fromTable, codeGuard };
  });

  const tupleConditions = tuples.map((row) => {
    const checks = row.map((parts, j) => {
      const { compParam, tAlias, field, needsSys, sysField } = compMeta[j];
      if (compParam.type === "token") {
        if (useOrdinary) {
          return componentToken(tAlias, field, compParam, parts, bind, "exact");
        }
        const matcher = tokenMatch(compParam, parts, bind, true);
        const normal = matcher(`${tAlias}.value`, `${tAlias}.system`, `${tAlias}.folded_digest`);
        if (parts.length === 2 && !parts[1] && sysField) {
          const sysOnly = matcher(`${tAlias}.value`, `${tAlias}.system`);
          return `((${tAlias}.code=${field} and (${normal})) or (${tAlias}.code=${sysField} and (${sysOnly})))`;
        }
        return needsSys ? `(${tAlias}.code=${field} and (${normal}))` : `(${normal})`;
      }
      return `(${predicate(kind, compParam, "", parts, field, bind, undefined, tAlias, useOrdinary, contained?.kind)})`;
    });
    return `(${checks.join(" and ")})`;
  });

  const joins = compMeta
    .slice(1)
    .map(
      (m) =>
        `join ${m.fromTable} ${m.tAlias} on ${m.tAlias}.key=t0.key and ${m.tAlias}.occurrence=t0.occurrence`
    )
    .join(" ");
  const guards = compMeta.map((m) => m.codeGuard).join(" and ");
  const scopeCheck = contained
    ? `t0.key=${contained.parentKey} and (t0.occurrence / ${containedCompositeStride})=${contained.occ}`
    : `t0.key=${alias}.key`;
  return `exists(select from ${compMeta[0].fromTable} t0 ${joins}
    where ${scopeCheck} and ${guards} and (${tupleConditions.join(" or ")}))`;
}

function filter(
  kind: string,
  code: string,
  value: string,
  bind: Bind,
  alias = "r",
  options: {
    pageExclusions?: boolean;
    local?: (sql:string) => void;
    candidates?: (sql: string, dated?: DatedText) => string;
    referenceSets?: PageReference[];
    intersectText?: boolean;
    taskTags?: string;
    senderKeys?: boolean;
    contained?: ContainedScope;
    versionColumn?: string;
  } = {}
): Predicate {
  const cs = options.contained;
  const verCol = options.versionColumn ?? `${alias}.current_version`;
  const {local, candidates = (sql) => kind === "Task" && alias !== "r" ? `${alias}.key in (${sql})` : `${alias}.key = any(array(${sql}))`, referenceSets, intersectText} = options;
  if (value.includes("\0")) throw new SearchError("Invalid search value");
  if (code === "_list") {
    if (cs) return "false";
    return value ? listMembership(value, bind) : "true";
  }
  if (code === "issue-discovery" || code === "_text" || communicationText(code)) {
    if (!value) {
      if (code === "issue-discovery" && kind !== "Task") throw new SearchError("issue-discovery requires Task");
      if (communicationText(code) && kind !== "Communication")
        throw new SearchError("Content search supports Communication only");
      if (code === "_text" && kind !== "Resource" && !hasNarrative(kind))
        throw new SearchError("Resource type has no narrative");
      return "true";
    }
    if (cs) {
      if (code === "issue-discovery" && kind !== "Task") throw new SearchError("issue-discovery requires Task");
      if (communicationText(code) && kind !== "Communication")
        throw new SearchError("Content search supports Communication only");
      if (code === "_text" && kind !== "Resource" && !hasNarrative(kind))
        throw new SearchError("Resource type has no narrative");
      if (!value.trim()) throw new SearchError("Expected search text");
      if (Buffer.byteLength(value) > 2046 &&
          value.toLowerCase().split(/[^\p{L}\p{N}]+/u).some(word => Buffer.byteLength(word) > 2046))
        throw new SearchError("Search words must fit in 2046 bytes");
      const phrase = value.startsWith('"') && value.endsWith('"');
      const needle = bind(value), quoted = bind(String(phrase));
      if (code === "_content") {
        const wholeCode = bind("@c:Communication:@whole");
        const fields = `(case when t.code=${wholeCode} then t.value::json else '[]'::json end)`;
        return `exists(select from term t where t.key=${cs.parentKey} and t.occurrence=${cs.occ} and t.code=${wholeCode}
          and case when ${quoted}::boolean then exists (
            select from json_array_elements_text(${fields}) f(s)
            where to_tsvector('simple',s) @@ phraseto_tsquery('simple',${needle}))
          else to_tsvector('simple',${fields}) @@ plainto_tsquery('simple',${needle}) end)`;
      }
      const field = bind(code === "payload-text" ? "@c:Communication:_content" : `@c:${cs.kind}:_text`);
      const words = `to_tsvector('simple',t.value) @@ (case when ${quoted}::boolean then phraseto_tsquery('simple',${needle})
                                      else plainto_tsquery('simple',${needle}) end)`;
      return `exists(select from term t where t.key=${cs.parentKey} and t.occurrence=${cs.occ} and t.code=${field} and ${words})`;
    }
    const text = textPredicate(kind, code, value, value.startsWith('"') && value.endsWith('"'), bind, options.taskTags);
    local?.(text.local(alias));
    return alias === "r" && !intersectText ? candidates(text.keys, text.dated) : text;
  }
  if (code.startsWith("_has:")) {
    if (cs) return "false";
    return reverse(kind, code, value, bind, alias);
  }
  const chain = /^([\w-]+)(?::([A-Z]\w*))?\.(.+)$/.exec(code);
  const [name, mod, ...tail] = (chain?.[1] ?? code).split(":");
  const p = parametersFor(kind).find((x) => x.code === name);
  if (!p || tail.length || mod === "")
    throw new SearchError("Unsupported search parameter " + code);
  if (p.type === "composite") {
    if (chain || mod) throw new SearchError("Unsupported composite");
    return composite(kind, p, value, bind, alias, cs);
  }
  if (chain) {
    const [, , target, child] = chain;
    if (containedEnabled)
      return forwardChain(kind, p, target, child, value, alias, bind, cs);
    return forward(kind, p, target, child.split(/[.:]/, 1)[0], alias, bind,
      (type, next) => filter(type, child, value, bind, next));
  }
  if (mod === "missing") {
    if (!value) return "true";
    if (value !== "true" && value !== "false")
      throw new SearchError("Expected boolean");
    // Presence of a logical ID follows from the resource key itself.
    if (name === "_id") return value === "false" ? "true" : "false";
    if (!cs && name === "_lastUpdated") {
      const present = `exists(select from revision v where v.key=${alias}.key and v.version=${verCol} and (v.body::jsonb->'meta'->>'lastUpdated') is not null)`;
      return value === "true" ? `not ${present}` : present;
    }
    if (cs) {
      const field = bind(`@c:${cs.kind}:${name}`);
      const exists = `exists(select from term t where t.key=${cs.parentKey} and t.occurrence=${cs.occ} and t.code=${field}`;
      if (complexPresence(kind, p)) {
        const present = `(${exists}) or exists(select from term t where t.key=${cs.parentKey} and t.occurrence=${cs.occ} and t.code=${bind(`@c-present:${cs.kind}`)} and t.value=${bind(name)}))`;
        return value === "true" ? `not ${present}` : present;
      }
      return (value === "true" ? "not " : "") + exists + ")";
    }
    const field = bind(name);
    const exists = `exists(select from ${referenceRows(p, bind)} t where t.key=${alias}.key and t.code=${field}`;
    if (kind === "Task" && alias !== "r" && name !== "summary") {
      return complexPresence(kind, p)
        ? taskMembership(
            alias,
            [field, "'@present'"],
            `v.code=${field} or (v.code='@present' and v.value=${field})`,
            value === "true"
          )
        : taskMembership(alias, field, "true", value === "true");
    }
    if (complexPresence(kind, p)) {
      const present = `(${exists}) or ${presentException(alias, field)})`;
      return value === "true" ? `not ${present}` : present;
    }
    return (value === "true" ? "not " : "") + exists + ")";
  }
  // Normalize :Type=id lists to the same local reference predicate as
  // Type/id, including historical references to that logical target.
  const typed = mod && kinds.has(mod) && localReference(p) &&
    (!p.target || p.target.includes(mod));
  if (
    mod && !typed &&
    !(
      (mod === "not" && ["reference", "token"].includes(p.type)) ||
      (mod === "identifier" && localReference(p)) ||
      (mod === "of-type" && isIdentifierToken(kind, p)) ||
      (mod === "text" && supportsTokenText(kind, p)) ||
      (["above", "below", "in", "not-in"].includes(mod) && terminologySource(kind, p)) ||
      (["exact", "contains"].includes(mod) && p.type === "string") ||
      (mod === "below" &&
        (p.type === "uri" || isCanonicalReference(p))) ||
      (mod === "above" && p.type === "uri" && !isCanonical(p.expression))
    )
  )
    throw new SearchError("Unsupported modifier");
  if (!value) return "true";
  const maxParts = p.type === "special" && p.code === "near" ? 4 : mod === "of-type" || p.type === "quantity" ? 3 : 2;
  const choices = alternatives(value, true, maxParts);
  if (cs && name === "_id") {
    const checks = choices.map((parts) => tokenMatch(p, parts, bind, true)(cs.childId, "''"));
    const matched = `(${checks.join(" or ")})`;
    return mod === "not" ? `not ${matched}` : matched;
  }
  // All _id lookups (typed and system-wide) resolve directly against the key column
  // (resource.key / task_listing.key) without storing _id rows in indexed_term.
  if (!cs && name === "_id" && (!mod || mod === "not")) {
    const ids: string[] = [];
    const seen = new Set<string>();
    for (const parts of choices) {
      const [first, code, ...rest] = parts;
      if (rest.length || (!first && !code)) throw new SearchError("Invalid token");
      const literal = code ?? first;
      if ((code !== undefined && first !== "") || !/^[A-Za-z0-9.-]{1,64}$/.test(literal))
        throw new SearchError("Invalid logical ID");
      const target = kinds.has(kind) ? `${kind}/${literal}` : literal;
      if (!seen.has(target)) {
        seen.add(target);
        ids.push(target);
      }
    }
    const lhs = kinds.has(kind) ? `${alias}.key` : `split_part(${alias}.key,'/',2)`;
    if (ids.length === 1) return `${lhs}${mod === "not" ? "<>" : "="}${bind(ids[0])}`;
    if (ids.length <= 16) return `${lhs} ${mod === "not" ? "not " : ""}in (${ids.map(bind).join(",")})`;
    return `${lhs} ${mod === "not" ? "<> all" : "= any"}(string_to_array(${bind(ids.join(","))},','))`;
  }
  // Resource._lastUpdated resolves directly against revision (v.recorded coarse bound +
  // exact meta.lastUpdated string) without storing 2.2M+ _lastUpdated rows in indexed_term.
  if (!cs && name === "_lastUpdated") {
    const checks = choices.map((parts) => {
      if (parts.length !== 1) throw new SearchError("Invalid date");
      const sql = compareLastUpdated(parts[0], bind, false, bind.now, "v");
      if (!sql) throw new SearchError("Invalid date");
      return sql;
    });
    return `exists(select from revision v where v.key=${alias}.key and v.version=${verCol} and (${checks.join(" or ")}))`;
  }
  const kindRange = !cs && kinds.has(kind) ? ` and t.key>'${kind}/' and t.key<'${kind}0' and split_part(t.key,'/',1)='${kind}'` : "";
  const termScope = cs ? `t.key=${cs.parentKey} and t.occurrence=${cs.occ}` : `t.key=${alias}.key${kindRange}`;
  if (mod === "text") {
    const textField = bind(cs ? `@c:${cs.kind}:@text:${name}` : "@text:" + name);
    const matches = choices.map((parts) => {
      if (parts.length !== 1 || !parts[0])
        throw new SearchError("Token :text does not accept pipe syntax");
      return `starts_with(${fold("t.value", bind)},${fold(bind(parts[0]), bind)})`;
    });
    return `exists(select from term t where ${termScope} and t.code=${textField} and (${matches.join(" or ")}))`;
  }
  if (mod === "of-type") {
    const ofTypeField = bind(cs ? `@c:${cs.kind}:@id-type:${name}` : "@id-type:" + name);
    const matches = choices.map((parts) => {
      if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2])
        throw new SearchError("Expected system|code|value for :of-type");
      const typeKey = bind(JSON.stringify([parts[0], parts[1]]));
      const val = bind(parts[2]);
      return `(t.system=${typeKey} and t.folded_digest=md5(lower(${val}))::uuid and t.value=${val})`;
    });
    return `exists(select from term t where ${termScope} and t.code=${ofTypeField} and (${matches.join(" or ")}))`;
  }
  if (mod === "identifier") {
    const idParam: Parameter = { ...p, type: "token" };
    const refIdField = bind(cs ? `@c:${cs.kind}:@ref-id:${name}` : "@ref-id:" + name);
    const sysOnly: string[] = [];
    const matches = choices.map((parts) => {
      const matcher = tokenMatch(idParam, parts, bind, true);
      if (parts.length === 2 && !parts[1])
        sysOnly.push(matcher("t.value", "t.system"));
      return matcher("t.value", "t.system", "t.folded_digest");
    });
    const refIdExists = `exists(select from term t where ${termScope} and t.code=${refIdField} and (${matches.join(" or ")}))`;
    if (!sysOnly.length) return refIdExists;
    const sysExists = cs
      ? `exists(select from term t where ${termScope} and t.code=${bind(`@c-system:${cs.kind}:@ref-id:${name}`)} and (${sysOnly.join(" or ")}))`
      : systemTokenExists(alias, refIdField, sysOnly.join(" or "));
    return `(${refIdExists} or ${sysExists})`;
  }
  if (p.type === "token" && ["in", "not-in", "above", "below"].includes(mod))
    return terminologySql(alias, name, kind, p, choices, mod, bind, cs);
  const field = bind(cs ? `@c:${cs.kind}:${name}` : name);
  const exists = `exists(select from ${cs ? "term" : referenceRows(p, bind)} t where ${termScope} and t.code=${field}`;
  if (typed) {
    for (const parts of choices) {
      if (parts.length !== 1 || !/^[A-Za-z0-9.-]{1,64}$/.test(parts[0]))
        throw new SearchError("Expected a logical ID for a typed reference");
      parts[0] = mod + "/" + parts[0];
    }
  }
  if (!cs && mod === "contains" && p.type === "string" && (name === "summary" || name === "title")
      && choices.every(parts => parts.length === 1)) {
    const needles = [...new Set(choices.map(([word]) => word))].map(bind);
    const resourceType = bind(kind);
    const match = needles.map(slot => `strpos(${fold("t.value", bind)},${fold(slot, bind)})>0`).join(" or ");
    local?.(`${alias}.kind=${resourceType} and ${exists} and (${match}))`);
    // Each literal has its own trigram probe. ANY/INTERSECT or the date
    // grouping consumes a set, so overlapping alternatives cannot add hits.
    const from = needles.length === 1 ? "" : `unnest(array[${needles}]::text[]) words(word) cross join lateral `;
    const needle = needles.length === 1 ? needles[0] : "words.word";
    return candidates(`select k collate "C" from ${from}public.title_keys(${field},${needle},0,'{}'::text[],${resourceType}) as keys(k)`);
  }
  // Under a Task edge, resolving the entire visible field once avoids
  // one random term probe per child. Complement at key level for :not.
  if (!cs && kind === "Task" && alias !== "r" && p.type === "token" && !identifierLookup(p.code)) {
    const matchers = choices.map((parts) => ({
      systemOnly: parts.length === 2 && !parts[1],
      match: tokenMatch(p, parts, bind, true),
    }));
    const normal = matchers.map(({ match }) => match("v.value", "v.system"));
    const sysOnly = matchers.filter((m) => m.systemOnly);
    if (!sysOnly.length)
      return taskMembership(alias, field, normal.join(" or "), mod === "not");
    const sysTests = sysOnly.map(({ match }) => match("v.value", "v.system"));
    return taskMembership(
      alias,
      [field, "'@system'"],
      `(v.code=${field} and (${normal.join(" or ")})) or (v.code='@system' and v.value=${field} and (${sysTests.join(" or ")}))`,
      mod === "not"
    );
  }
  const referenceTags: string[] = [];
  let tagged = 0;
  const collectKeys = !cs && (intersectText || (options.senderKeys && p.code === "sender"));
  const canTag = !cs && (collectKeys ? textRef(p.code) :
    referenceSets && (p.code === "subject" || p.code === "author"));
  const systemOnlyTerms: string[] = [];
  const terms = choices.map((parts) => {
    if (p.type === "token") {
      const matcher = tokenMatch(p, parts, bind, true);
      if (parts.length === 2 && !parts[1])
        systemOnlyTerms.push(matcher("t.value", "t.system"));
      return matcher("t.value", "t.system", "t.folded_digest");
    }
    return predicate(
      kind,
      p,
      mod,
      parts,
      field,
      bind,
      canTag ? (tags) => { tagged++; referenceTags.push(...tags); } : undefined,
      "t",
      !cs,
      cs?.kind
    );
  });
  if (collectKeys && tagged === choices.length && mod !== "not")
    return {
      keys: `select t.key from ${referenceRows(p, bind)} t where t.code=${field} and (${terms.join(" or ")})`,
      senderOnly: p.code === "sender",
      referenceTags,
    };
  if (!cs && referenceSets && p.type === "reference" && !mod &&
      choices.every(([v]) => /^[A-Z][A-Za-z]+\//.test(stripLocalBase(v, bind.base) ?? v))) {
    referenceSets.push({
      code: p.code,
      keys: `select t.key from ${referenceRows(p, bind)} t where t.code=${field} and (${terms.join(" or ")})`,
      referenceTags: tagged === choices.length ? referenceTags : undefined,
    });
    return "true";
  }
  if (systemOnlyTerms.length) {
    const sysExists = cs
      ? `exists(select from term t where ${termScope} and t.code=${bind(`@c-system:${cs.kind}:${name}`)} and (${systemOnlyTerms.join(" or ")}))`
      : systemTokenExists(alias, field, systemOnlyTerms.join(" or "));
    const matched = `(${exists} and (${terms.join(" or ")})) or ${sysExists})`;
    return mod === "not" ? `not ${matched}` : matched;
  }
  if (!cs && options.pageExclusions && name === "category" && mod === "not" && p.type === "token") {
    // A full page search visits every matching key. Read excluded keys
    // once under RLS instead of probing every document for a rare tag.
    // term.key is NOT NULL. A negative token excludes the entire resource
    // if any coding matches, including one in a repeated category.
    return `${alias}.key not in (select t.key from term t where t.code=${field}
      and t.key like 'Composition/%' and (${terms.join(" or ")}))`;
  }
  return `${mod === "not" ? "not " : ""}${exists} and (${terms.join(" or ")}))`;
}

// Extract only a disjunction on the same scalar field. The caller can
// plan these exactly like comma alternatives while keeping decoded literals
// intact. Never pull a term out of a negation, a hop or a mixed disjunction.
function summaryAlternatives(node: Expr): string[] | undefined {
  if (node.op === "or") {
    const left = summaryAlternatives(node.left), right = summaryAlternatives(node.right);
    if (left && right) return [...left, ...right];
  }
  if (node.op === "test" && !node.hops?.length && node.path === "summary" &&
      node.operator === "co" && node.value && !node.value.includes("\0"))
    return [node.value];
}

// Decode the token once for either the term index or a projected row.
// Keep each code bound to its own system in repeated CodeableConcepts.
function tokenMatch(p: Parameter, parts: string[], bind: Bind, exact: boolean) {
  const [first, code, ...rest] = parts;
  if (rest.length || (!first && !code)) throw new SearchError("Invalid token");
  if (code !== undefined && disallowsTokenSystem(p))
    throw new SearchError("Token system is not allowed for " + p.code);
  // A logical ID has no namespace. An explicit empty system (|abc)
  // is equivalent to abc and uses the same case-sensitive lookup.
  const logicalId = exact && p.code === "_id";
  const literal = code ?? first;
  if (logicalId && ((code !== undefined && first !== "") || !/^[A-Za-z0-9.-]{1,64}$/.test(literal)))
    throw new SearchError("Invalid logical ID");
  const system = code === undefined || logicalId ? undefined : bind(first);
  const key = literal ? bind(literal) : undefined;
  const compare = (a: string, b: string) => exact ? `${a}=${b}` : `lower(${a})=lower(${b})`;
  return (column: string, namespace: string, digest?: string, nullableValue = false) => {
    const conditions: string[] = [];
    if (system) conditions.push(compare(`coalesce(${namespace},'')`, system));
    if (key) {
      if (digest) conditions.push(`${digest}=md5(lower(${key}))::uuid`);
      conditions.push(nullableValue ? `(${column} is not null and ${compare(column, key)})` : compare(column, key));
    }
    return conditions.join(" and ");
  };
}

const filterNamespaces = new Map<string, string>([
  ["loinc", "http://loinc.org"],
  ["snomed", "http://snomed.info/sct"],
  ["rxnorm", "http://www.nlm.nih.gov/research/umls/rxnorm"],
  ["ucum", "http://unitsofmeasure.org"],
]);

// One witness for the entire bracket and tail. Anchor on the parent row
// even when a choice branch has no token or is used under negation.
function repeatedCondition(kind: string, repeat: Repetition, where: Expr | undefined,
  tail: Expr, alias: string, bind: Bind, extension: (code: FilterExtension) => void) {
  function test(node: Expr): string {
    if (node.op === "not") return `not (${test(node.child)})`;
    if (node.op === "and" || node.op === "or")
      return `(${test(node.left)} ${node.op} ${test(node.right)})`;
    if (node.op !== "test" || node.hops?.length) throw new SearchError("Expected a repeated field");
    const {path,operator: op,value} = node;
    const code = repeat.fields.get(path);
    const p = parametersFor(kind).find(x => x.code === code);
    if (!p || !value) throw new SearchError("Unsupported repeated field " + path);
    const field = bind(p.code);
    let check: string;
    if (op === "pr" && /^(true|false)$/i.test(value)) {
      check = `t.code=${field} or (t.code='@present' and t.value=${field})`;
    } else if (p.type === "token" && (op === "eq" || op === "ne" || op === "exact")) {
      if (op === "exact") extension(op);
      check = componentToken("t", field, p, filterTokenParts(value, op), bind, op);
    } else if (p.type === "reference" && op === "re") {
      check = `t.code=${field} and (${predicate(kind,p,"",[value],field,bind)})`;
    } else throw new SearchError("Unsupported repeated field comparison");
    return `${op === "pr" && value.toLowerCase() === "false" ? "not " : ""}exists(
      select from term t where t.key=rep.key and t.occurrence=rep.occurrence and (${check}))`;
  }
  return `exists(select from term rep where rep.key=${alias}.key and rep.code='@repeat'
    and rep.value=${bind(repeat.path)} and ${where ? test(where)+" and " : ""}${test(tail)})`;
}

function filterTokenParts(value: string, op: string) {
  const parts = alternatives(value, false)[0];
  if (op !== "exact" && parts.length === 2)
    parts[0] = filterNamespaces.get(parts[0].toLowerCase()) ?? parts[0];
  return parts;
}

// Keep boolean structure intact. Expanding ANDs of ORs into branches
// multiplies work and can make a small user expression enormous.
function booleanFilter(kind: string, input: string, bind: Bind, listing: boolean, summaries?: string[][]) {
  let tree: Expr;
  try {
    tree = parseFilter(input);
  } catch (e) {
    throw new SearchError(e instanceof Error ? e.message : "Invalid _filter");
  }
  // Classify while resolving paths, including predicates inside repeated
  // fields. Keep only the first extension, never the caller's literal.
  let filterExtension: FilterExtension | undefined;
  function extension(code: FilterExtension) { filterExtension ??= code; }
  let grouped = listing;
  function visit(node: Expr, resource: string, alias: string): Predicate {
    if (node.op === "has") {
      extension(node.bracketed ? "bracketed-reverse" : "reverse-predicate");
      grouped = false;
      return reverseExists(resource, node.source, node.reference, alias, bind,
        (type, next) => visit(node.child, type, next));
    }
    if (node.op === "not") return `not (${conditionFor(alias, visit(node.child, resource, alias))})`;
    if (node.op !== "test")
      return combine(alias, node.op, operands(node, node.op).map(n => visit(n, resource, alias)));
    const { path, operator: op, value } = node;
    if (node.hops?.length) {
      grouped = false;
      const [hop, ...hops] = node.hops;
      if (hop.target) extension("typed-hop");
      const repeat = repetition(resource);
      if (repeat && repeat.path === hop.reference) {
        if (hop.target) throw new SearchError("A repeated element has no resource type qualifier");
        return repeatedCondition(resource, repeat, hop.where, { ...node, hops }, alias, bind, extension);
      }
      const edge = parametersFor(resource).find(p => p.code === hop.reference);
      if (!edge) throw new SearchError("Unknown chain reference");
      return forward(resource, edge, hop.target, hops[0]?.reference ?? path,
        alias, bind, (type, next) => {
          const tail = visit({ ...node, hops }, type, next);
          return hop.where ? combine(next, "and", [visit(hop.where, type, next), tail]) : tail;
        });
    }
    if (op === "match" || op === "phrase" || op === "exact" || op === "within") extension(op);
    if (resource === "Communication" && communicationText(path) && op === "co")
      extension("content-substring");
    if (op === "match" || op === "phrase") {
      grouped = false;
      if (path !== "_text" && !communicationText(path))
        throw new SearchError("Expected _text, payload-text or _content for full-text comparison");
      return textPredicate(resource, path, value, op === "phrase", bind);
    }
    // Literal substring checks never search JSON syntax or cross fields.
    if (resource === "Communication" && path === "_content" && op === "co" && value)
      return `exists(select from term t, json_array_elements_text(public.content_fields(t.code,t.value)) f(s)
        where t.key=${alias}.key and t.code='@whole' and strpos(lower(s),lower(${bind(value)}))>0)`;
    // Ordinary _content uses lexemes and cannot substitute for this.
    if (resource === "Communication" && path === "payload-text" && op === "co" && value)
      return `exists(select from term t where t.key=${alias}.key and t.code='_content'
        and strpos(lower(t.value),lower(${bind(value)}))>0)`;
    const p = parametersFor(resource).find((x) => x.code === path);
    if (!p || p.type === "composite" || !value || value.includes("\0"))
      throw new SearchError("Unsupported _filter path or value");
    if (p.type === "uri" && op !== "pr") extension("uri-comparison");
    // Ordinary equality on dates and numbers tests an implicit range.
    // Keep that operation distinct from precision-sensitive _filter eq.
    if (op === "within" && (p.type === "date" || p.type === "number")) {
      grouped = false;
      if (path === "_lastUpdated") {
        const verCol = listing && alias === "r" ? "r.version" : `${alias}.current_version`;
        const sql = compareLastUpdated("eq" + value, bind, false, bind.now, "v");
        if (!sql) throw new SearchError("Invalid date comparison");
        return `exists(select from revision v where v.key=${alias}.key and v.version=${verCol} and (${sql}))`;
      }
      const field = bind(path);
      const check = predicate(resource, p, "", ["eq" + value], field, bind);
      return `exists(select from term t where t.key=${alias}.key and t.code=${field} and (${check}))`;
    }
    // _filter has one literal per comparison. Decode FHIR escapes after
    // JSON string decoding. A comma here is data, not an OR separator.
    if (p.type === "token" && ["in", "ni", "ss", "sb"].includes(op)) {
      grouped = false;
      const parts = op === "in" || op === "ni" ? alternatives(value, false)[0] : filterTokenParts(value, op);
      const modifier = op === "in" ? "in" : op === "ni" ? "not-in" : op === "sb" ? "below" : "above";
      return terminologySql(alias, path, resource, p, [parts], modifier, bind);
    }
    const parts = p.type === "token" && ["eq", "ne", "exact"].includes(op)
      ? filterTokenParts(value, op) : undefined;
    if (listing && alias === "r" && parts && op === "exact" && path === "field") {
      if (parts.length === 2) {
        const projected = listingPredicate(path, value, bind, () => [parts]);
        if (projected) return `(${projected.condition}) is true`;
      }
    }
    const token = parts ? tokenMatch(p, parts, bind, op === "exact") : undefined;
    if (listing && alias === "r") {
      const projected = token
        ? (path !== "status" || !value.includes("|")) && listingToken(path, op === "ne", token)
        : listingComparison(path, op, value, bind);
      if (projected) {
        if (!["status", "business-status", "tracker"].includes(path) || (op === "pr" && path !== "status"))
          grouped = false;
        return projected;
      }
    }
    grouped = false;
    if (op === "pr" && /^(true|false)$/i.test(value))
      return filter(
        resource,
        path + ":missing",
        value.toLowerCase() === "true" ? "false" : "true",
        bind,
        alias,
        { versionColumn: listing && alias === "r" ? "r.version" : undefined }
      );
    // _id resolves directly against split_part(key, '/', 2) without indexed_term rows.
    if (path === "_id" && token) {
      const expr = token(`split_part(${alias}.key,'/',2)`, "''");
      return op === "ne" ? `not (${expr})` : expr;
    }
    // _lastUpdated resolves directly against revision without indexed_term rows.
    if (path === "_lastUpdated") {
      const verCol = listing && alias === "r" ? "r.version" : `${alias}.current_version`;
      if (["eq", "ne", "sa", "eb", "po", "ap", "co"].includes(op)) {
        const valueExpr = `(v.body::jsonb->'meta'->>'lastUpdated')`;
        const sql =
          op === "ne"
            ? compareDate("ne" + value, "'_lastUpdated'", bind, false, true, bind.now, "v", valueExpr)
            : compareLastUpdated(op + value, bind, true, bind.now, "v");
        if (!sql) throw new SearchError("Invalid date comparison");
        const check = op === "ne" ? `${valueExpr} is not null and not (${sql})` : sql;
        return `exists(select from revision v where v.key=${alias}.key and v.version=${verCol} and (${check}))`;
      }
      if (["gt", "ge", "lt", "le"].includes(op)) {
        const sql = compareLastUpdated(op + value, bind, false, bind.now, "v");
        if (!sql) throw new SearchError("Invalid date comparison");
        return `exists(select from revision v where v.key=${alias}.key and v.version=${verCol} and (${sql}))`;
      }
      throw new SearchError("Unsupported _filter comparison");
    }
    // A filter literal is already decoded. Keep the trigram lookup as
    // a membership check in mixed expressions. A set-returning function
    // hides its cardinality from the planner. Unioning a broad posting
    // into a narrow chain can cause tens of thousands of random probes.
    if (p.type === "string" && (path === "summary" || path === "title") && op === "co" && hasTrigram(value)) {
      return `${alias}.key in (select k collate "C" from public.title_keys(${bind(path)},${bind(value)},0,'{}'::text[],${bind(resource)}) as keys(k))`;
    }
    const field = bind(path);
    const systemOnlyToken = parts !== undefined && parts.length === 2 && !parts[1];
    if (token && resource === "Task" && alias !== "r" && !identifierLookup(path)) {
      const test = token("v.value", "v.system");
      if (systemOnlyToken || (op === "ne" && p.code !== "_id")) {
        const normalCheck = op === "ne" ? `not (${test})` : test;
        const sysCheck = systemOnlyToken ? normalCheck : "true";
        return taskMembership(
          alias,
          [field, "'@system'"],
          `(v.code=${field} and (${normalCheck})) or (v.code='@system' and v.value=${field} and (${sysCheck}))`
        );
      }
      return taskMembership(alias, field, op === "ne" ? `not (${test})` : test);
    }
    function folded(v: string) {
      const key = bind(v);
      if (bind.foldedStrings) return `${fold("t.value", bind)}=${fold(key, bind)}`;
      return `t.folded_digest=md5(lower(${key}))::uuid and lower(t.value)=lower(${key})`;
    }
    let referenceTags: string[] | undefined;
    function match(p: Parameter) {
      if (token) return token("t.value", "t.system", "t.folded_digest");
      if (p.type === "string") {
        if (p.code === "phonetic") {
          if (op === "eq" || op === "ne")
            return predicate(resource, p, "exact", [value], field, bind);
          if (op === "sw" || op === "co")
            return predicate(
              resource,
              p,
              op === "sw" ? "" : "contains",
              [value],
              field,
              bind
            );
          throw new SearchError("Unsupported _filter comparison");
        }
        if (op === "eq" || op === "ne") return folded(value);
        if (op === "ew")
          return `starts_with(reverse(${fold("t.value", bind)}),reverse(${fold(bind(
            value
          ), bind)}))`;
        if (op === "sw" || op === "co")
          return predicate(
            resource,
            p,
            op === "sw" ? "" : "contains",
            [value],
            field,
            bind
          );
        const cmp = ({ gt: ">", ge: ">=", lt: "<", le: "<=" } as Record<string, string>)[op];
        if (cmp) {
          const trimmed = value.trim();
          if (!trimmed)
            throw new SearchError("String ordering requires a non-whitespace value");
          // Match String.trim() even on installations with a C locale.
          const spaces = "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";
          const leadCodePoint = (expr: string) =>
            `ascii(lower(nullif(left(ltrim(${expr},'${spaces}'),1),'')))`;
          return `${leadCodePoint("t.value")} ${cmp} ${leadCodePoint(bind(trimmed))}`;
        }
      }
      if (p.type === "uri") {
        if (op === "eq" || op === "ne")
          return predicate(
            resource,
            p,
            "",
            isCanonical(p.expression) || isCanonicalDefinition(resource, p)
              ? alternatives(value, false)[0]
              : [value],
            field,
            bind
          );
        if (op === "sw") return `starts_with(t.value,${bind(value)})`;
        if (op === "ew")
          return `starts_with(reverse(t.value),reverse(${bind(value)}))`;
        if (op === "co") return `strpos(t.value,${bind(value)})>0`;
      }
      if (localReference(p) && op === "re")
        return predicate(resource, p, "", [value], field, bind, textRef(p.code) ? (tags) => { referenceTags = tags; } : undefined);
      if (p.type === "number" && (op === "eq" || op === "ne")) {
        const sql = compareNumber(value, field, bind, true, true);
        if (!sql) throw new SearchError("Invalid numeric comparison");
        return sql;
      }
      if (p.type === "number" && (op === "ap" || op === "co")) {
        const sql = compareNumber(op + value, field, bind, false, true);
        if (!sql) throw new SearchError("Invalid numeric comparison");
        return sql;
      }
      if (p.type === "date" && ["eq", "ne", "sa", "eb", "po", "ap", "co"].includes(op)) {
        const sql = compareDate(op + value, field, bind, dateIndexMode(resource, p), true, bind.now);
        if (!sql) throw new SearchError("Invalid date comparison");
        return sql;
      }
      if (p.type === "quantity") {
        const parts = alternatives(value, false, 3)[0];
        if (parts[1]) parts[1] = filterNamespaces.get(parts[1].toLowerCase()) ?? parts[1];
        const sql = compareQuantity(parts, field, bind, op);
        if (!sql) throw new SearchError("Invalid quantity comparison");
        return sql;
      }
      if (
        ["date", "number"].includes(p.type) &&
        ["gt", "ge", "lt", "le"].includes(op)
      )
        return predicate(resource, p, "", [op + value], field, bind);
      throw new SearchError("Unsupported _filter comparison");
    }
    // Quantity inequality must keep the same unit eligibility check.
    const check = `t.code=${field} and ${op === "ne" && p.type !== "quantity" ? "not " : ""}(${match(p)})`;
    // A typed reference can drive a lookup by target. Keeping its keys
    // enumerable lets a sibling text predicate intersect at the child.
    if (op === "re" && /^[A-Z][A-Za-z]+\//.test(stripLocalBase(value, bind.base) ?? value))
      return { keys: `select t.key from ${referenceRows(p, bind)} t where ${check}`, referenceTags, senderOnly: p.code === "sender" };
    if (token && (systemOnlyToken || (op === "ne" && p.code !== "_id"))) {
      const sysCondition = systemOnlyToken
        ? `${op === "ne" ? "not " : ""}(${token("t.value", "t.system")})`
        : undefined;
      return `(exists(select from term t where t.key=${alias}.key and ${check}) or ${systemTokenExists(alias, field, sysCondition)})`;
    }
    return `exists(select from ${referenceRows(p, bind)} t where t.key=${alias}.key and ${check})`;
  }
  const predicates: Predicate[] = [];
  for (const node of operands(tree, "and")) {
    const words = summaries && summaryAlternatives(node);
    if (summaries && words) {
      grouped = false;
      summaries.push(words);
    } else predicates.push(visit(node, kind, "r"));
  }
  return { predicates, grouped, filterExtension };
}
// Shared sort field validation and value expression compiler used by both
// ordinary and contained searches so special/composite rejections, quantity
// ordering, number Ranges, date intervals and folded strings stay identical.
function parseSortItem(parameters: readonly Parameter[], item: string, currentLen: number) {
  const field = item.replace(/^-/, "");
  const p = parameters.find((x) => x.code === field);
  if (!p || p.type === "composite" || p.type === "special" || currentLen >= 12)
    throw new SearchError("Invalid sort");
  return { field, param: p, desc: item.startsWith("-") };
}

function sortExpression(
  kind: string,
  p: Parameter,
  desc: boolean,
  bind: Bind,
  useIndexedTemporal: boolean
) {
  if (p.type === "date") {
    const interval = isDateInterval(kind, p);
    return useIndexedTemporal
      ? desc && interval ? "s.date_high" : "s.date_low"
      : desc && interval ? rangeEnd("s.value") : rangeStart("s.value");
  }
  if (p.type === "number") {
    return expressionTypes(p.expression, kind).includes("Range")
      ? desc
        ? "(case when strpos(s.value,'/')>0 then coalesce(nullif(split_part(s.value,'/',2),'')::numeric,'infinity'::numeric) else s.value::numeric end)"
        : "(case when strpos(s.value,'/')>0 then coalesce(nullif(split_part(s.value,'/',1),'')::numeric,'-infinity'::numeric) else s.value::numeric end)"
      : "s.value::numeric";
  }
  if (p.type === "quantity") return quantityOrder(desc);
  if (p.type === "string") return fold("s.value", bind);
  return "s.value";
}

const controls = new Set([
  childParam,
  ...(containedEnabled ? ["_contained", "_containedType"] : []),
  "_total",
  "_sort",
  "_count",
  "_offset",
  "_maxresults",
  "_stoke-excerpt",
  "_elements",
  "_summary",
]);

const nonOrdinaryControls = new Set([
  ...controls,
  "_filter",
  "_facet",
  "_cursor",
  "branch",
  "_include",
  "_revinclude",
  "_include:iterate",
  "_revinclude:iterate",
]);

// Leniency applies only to a syntactically valid unknown root. A bad
// modifier on a control, special search or known root must still fail.
const reservedRoots = new Set([...nonOrdinaryControls, "_type", "_has", "_list", "_text", "_content", "payload-text", "issue-discovery", "_format"]);
function isUnknownParameter(kind: string, code: string): boolean {
  const name = code.split(/[.:]/, 1)[0];
  if (reservedRoots.has(name) || parametersFor(kind).some(p => p.code === name)) return false;
  return /^[\w-]+(?::[\w-]+)?(?:\.[\w-]+(?::[\w-]+)?)*$/.test(code);
}

// FHIR R4 search ignores empty ordinary parameters instead of treating them as
// errors. Under Prefer: handling=lenient, also ignore unrecognized top-level
// parameter names while keeping unsupported modifiers, controls, and invalid
// values on known parameters as 400 errors.
/** Limits on one search. A longer list of values belongs in one comma-separated parameter. */
export const maxSearchParameters = 512;
export const maxSearchValues = 16384;
/** Refuse an oversized search before any work that grows with its parameters. */
export function checkSearchSize(params: URLSearchParams) {
  if (params.size > maxSearchParameters)
    throw new SearchError(`A search is limited to ${maxSearchParameters} parameters`, 422);
}

export function normalizeSearchParamsWithHandling(
  kind: string,
  params: URLSearchParams,
  lenient = false
): { params: URLSearchParams; ignored: string[] } {
  checkSearchSize(params);
  if (kind !== "Resource" && !kinds.has(kind)) throw new SearchError("Unsupported resource type");
  let needsRewrite = false;
  for (const [code, value] of params) {
    if (value === "" || (lenient && isUnknownParameter(kind, code))) {
      needsRewrite = true;
      break;
    }
  }
  if (!needsRewrite) return { params, ignored: [] };
  const effective = new URLSearchParams();
  const ignoredSet = new Set<string>();
  const checkBind = Object.assign(() => "?", { budget: new TraversalBudget() });
  for (const [code, value] of params) {
    if (lenient && isUnknownParameter(kind, code)) {
      ignoredSet.add(code);
      continue;
    }
    if (value !== "") {
      effective.append(code, value);
      continue;
    }
    if (nonOrdinaryControls.has(code) || (kind === "Resource" && code === "_type"))
      throw new SearchError("Empty or invalid search parameter");
    filter(kind, code, "", checkBind);
  }
  return { params: effective, ignored: [...ignoredSet] };
}

export function normalizeSearchParams(kind: string, params: URLSearchParams): URLSearchParams {
  return normalizeSearchParamsWithHandling(kind, params, false).params;
}

export function plan(
  kind: string,
  params: URLSearchParams,
  branches?: URLSearchParams[],
  scopeCounts = false,
  // typeFirst is an offline comparison. datedText requires the DB projection.
  options?: SearchIndexes & { typeFirst?: boolean; compartment?: CompartmentScope }
) {
  const isSystem = kind === "Resource";
  if (!isSystem && !kinds.has(kind)) throw new SearchError("Unsupported resource type");
  params = normalizeSearchParams(kind, params);
  let containedMode: "false" | "true" | "both" = "false";
  let containedType: "container" | "contained" | undefined;
  if (containedEnabled) {
    const containedVals = params.getAll("_contained");
    const containedTypeVals = params.getAll("_containedType");
    if (containedVals.length > 1 || containedTypeVals.length > 1)
      throw new SearchError("Duplicate search control");
    const rawContained = containedVals[0] ?? "false";
    if (!["false", "true", "both"].includes(rawContained))
      throw new SearchError("Unsupported _contained value");
    containedMode = rawContained as "false" | "true" | "both";
    const containedTypeRaw = containedTypeVals[0];
    if (containedTypeRaw !== undefined && !["container", "contained"].includes(containedTypeRaw))
      throw new SearchError("Unsupported _containedType value");
    if (containedMode === "false" && containedTypeRaw !== undefined)
      throw new SearchError("_containedType requires _contained=true or _contained=both");
    containedType =
      containedMode === "false"
        ? undefined
        : (containedTypeRaw as "container" | "contained" | undefined) ?? "container";
  }
  // A workbench union can repeat a pasted title or text search under
  // every scope. Plan identical conjuncts once at the root so all words
  // use the same scalar lookup as in ordinary search. Keep comma groups
  // intact and leave child and traversal expressions at their own alias.
  const common = new URLSearchParams();
  if (branches?.length) {
    for (const [name, value] of branches[0]) {
      if ((name === "summary:contains" || name === "_text" || name === "issue-discovery") &&
          !common.has(name, value) && branches.every(b => b.has(name, value)))
        common.append(name, value);
    }
    if (common.size) {
      params = new URLSearchParams(params);
      for (const [name, value] of common) params.append(name, value);
    }
  }
  const parameters = parametersFor(kind);
  // Validate every sort key, but a count needs no sort join or sort-only
  // bindings. A facet request can still use the full unordered match set.
  const countOnly =
    params.get("_summary") === "count" ||
    (params.has("_count") && Number(params.get("_count")) === 0);
  const values: string[] = [];
  const budget = new TraversalBudget();
  const chainHops = new Map<string, ChainHop>();
  let filterExtension: FilterExtension | undefined;
  const terminologyRequests: TerminologyTracker = { valueSets: new Set(), subsumptions: new Map(), budget: new TerminologyBudget(), collect: !!options?.collectTerminology };
  const bareReferences: BareReferenceTracker = { groups: new Map(), seen: new Set() };
  const base = localBasePrefix(options?.base);
  let cachedBaseSlot: string | undefined;
  const bind: Bind = Object.assign((v: string) => {
    // PostgreSQL itself refuses more than 65,535 values, as a storage error.
    if (values.length >= maxSearchValues)
      throw new SearchError(`A search is limited to ${maxSearchValues} values`, 422);
    return "$" + values.push(v);
  }, {
    base,
    baseSlot: base ? () => (cachedBaseSlot ??= "$" + values.push(base)) : undefined,
    now: options?.now,
    terminology: options?.terminology,
    terminologyRequests,
    foldedStrings: options?.foldedStrings,
    budget,
    chainHops,
    bareReferences,
    taskSpaces: options?.taskSpaces,
    taskUpdated: options?.taskUpdated,
    datedText: options?.datedText,
    taskText: options?.taskText,
    textReferences: options?.textReferences,
    referenceEdges: options?.referenceEdges,
    communicationLinks: options?.communicationLinks,
  });
  if (containedType) {
    if (isSystem) throw new SearchError("Contained search requires a resource type");
    if (options?.compartment) throw new SearchError("Contained search is not supported in compartments");
    if (branches) throw new SearchError("Contained search is not supported in unions");
    if (params.has("_filter")) throw new SearchError("_filter is not supported with _contained");
    if (params.has("_maxresults")) throw new SearchError("_maxresults is not supported with _contained");
    if (params.has("_stoke-excerpt")) throw new SearchError("_stoke-excerpt is not supported with _contained");
    if (params.has("_facet")) throw new SearchError("_facet is not supported with _contained");
    if (params.has("_list")) throw new SearchError("_list is not supported with _contained");
    const elements = parseProjection(params);
    const includes: IncludeRule[] = [];
    const filterEntries: [string, string][] = [];
    const standSortCodes: string[] = [];
    const contSortCodes: string[] = [];
    const containedOrder: string[] = [];
    let count = 50, offset = 0;
    for (const [code, value] of params) {
      if (!value || value.includes("\0"))
        throw new SearchError("Empty or invalid search parameter");
      if (controls.has(code) && code !== "_elements" && params.getAll(code).length !== 1)
        throw new SearchError("Duplicate search control");
      if (code.startsWith("_has:"))
        throw new SearchError("Reverse chaining is not supported with _contained");
      switch (code) {
        case "_contained":
        case "_containedType":
        case "_elements":
        case "_summary":
          break;
        case "_count":
        case "_offset":
          if (
            !/^\d+$/.test(value) ||
            Number(value) > (code === "_count" ? 1000 : 2147483647)
          )
            throw new SearchError("Invalid " + code);
          if (code === "_count") count = Number(value);
          else offset = Number(value);
          break;
        case "_total":
          if (!["accurate", "none", "estimate"].includes(value))
            throw new SearchError("Unsupported total");
          break;
        case "_sort":
          for (const [index, item] of value.split(",").entries()) {
            const { field, param: p, desc } = parseSortItem(parameters, item, index);
            if (field === "_id") {
              containedOrder.push(
                `${containedType === "contained" ? "m.child_id" : "m.key"} ${desc ? "desc" : "asc"} nulls last`
              );
            } else if (field === "_lastUpdated" && !countOnly) {
              const contCode = bind(`@c:${kind}:_lastUpdated`);
              contSortCodes.push(contCode);
              const expression = sortExpression(kind, p, desc, bind, false);
              if (containedMode === "both") {
                const standTs = `(select v.recorded from revision v where v.key=m.key and v.version=m.version)`;
                containedOrder.push(
                  `(case when m.contained is null then ${standTs} else ${desc ? "max" : "min"}(${expression}) filter (where s.code=${contCode}) end) ${desc ? "desc" : "asc"} nulls last`
                );
              } else {
                containedOrder.push(
                  `${desc ? "max" : "min"}(${expression}) filter (where s.code=${contCode}) ${desc ? "desc" : "asc"} nulls last`
                );
              }
            } else if (!countOnly) {
              const standCode = containedMode === "both" ? bind(field) : undefined;
              const contCode = bind(`@c:${kind}:${field}`);
              if (standCode) standSortCodes.push(standCode);
              contSortCodes.push(contCode);
              const expression = sortExpression(kind, p, desc, bind, false);
              const codeMatch = standCode
                ? `(case when m.contained is null then s.code=${standCode} else s.code=${contCode} end)`
                : `s.code=${contCode}`;
              containedOrder.push(
                `${desc ? "max" : "min"}(${expression}) filter (where ${codeMatch}) ${desc ? "desc" : "asc"} nulls last`
              );
            }
          }
          break;
        case "_include":
          if (containedType !== "contained")
            throw new SearchError("_include is not supported with _containedType=container");
          addIncludes(includes, budget, kind, code, value);
          break;
        case "_revinclude":
        case "_include:iterate":
        case "_revinclude:iterate":
          throw new SearchError("Reverse and iterative includes are not supported with _contained");
        default:
          filterEntries.push([code, value]);
      }
    }
    const arms: string[] = [];
    if (containedMode === "both") {
      const standClauses = [`r.kind=${bind(kind)}`, "not r.deleted"];
      for (const [code, value] of filterEntries)
        standClauses.push(conditionFor("r", filter(kind, code, value, bind, "r")));
      arms.push(
        `select r.key,r.current_version as version,null::integer as contained,split_part(r.key,'/',2) collate "C" as child_id
         from resource r where ${standClauses.join(" and ")}`
      );
    }
    const cs: ContainedScope = { kind, parentKey: "r.key", occ: "c.occurrence", childId: "c.value" };
    const contClauses = ["not r.deleted"];
    const prevNoSpend = bind.noSpend;
    if (containedMode === "both") bind.noSpend = true;
    try {
      for (const [code, value] of filterEntries)
        contClauses.push(conditionFor("r", filter(kind, code, value, bind, "r", { contained: cs })));
    } finally {
      bind.noSpend = prevNoSpend;
    }
    arms.push(
      `select r.key,r.current_version as version,c.occurrence as contained,c.value collate "C" as child_id
       from resource r join term c on c.key=r.key and c.code=${bind("@contained:" + kind)}
       where ${contClauses.join(" and ")}`
    );
    const baseMatches = arms.length === 1 ? arms[0] : arms.map((a) => `(${a})`).join(" union all ");
    const sortJoin = !contSortCodes.length
      ? ""
      : containedMode === "both" && standSortCodes.length
      ? `left join term s on s.key=m.key and ((m.contained is null and s.code in (${standSortCodes.join(",")})) or (m.contained is not null and s.occurrence=m.contained and s.code in (${contSortCodes.join(",")})))`
      : `left join term s on s.key=m.key and m.contained is not null and s.occurrence=m.contained and s.code in (${contSortCodes.join(",")})`;
    let sql: string;
    if (containedType === "contained") {
      containedOrder.push("m.key", "m.contained nulls first");
      sql = `select m.key,m.version,m.contained,m.child_id as "childId"
        from (${baseMatches}) m ${sortJoin}
        ${sortJoin ? "group by m.key,m.version,m.contained,m.child_id" : ""}
        order by ${containedOrder.join(",")}`;
    } else {
      containedOrder.push("m.key");
      sql = sortJoin
        ? `select m.key,m.version from (${baseMatches}) m ${sortJoin} group by m.key,m.version order by ${containedOrder.join(",")}`
        : `select distinct m.key,m.version from (${baseMatches}) m order by ${containedOrder.join(",")}`;
    }
    const countKeys = countOnly
      ? containedType === "contained"
        ? `select m.key,m.contained from (${baseMatches}) m`
        : `select distinct m.key from (${baseMatches}) m`
      : undefined;
    return {
      idOrder: undefined,
      leading: undefined,
      bounded: false,
      pageTotal: false,
      filterExtension: undefined,
      listingSource: undefined,
      counts: undefined,
      groupedTotal: undefined,
      countKeys,
      overflowCount: undefined,
      containedType,
      sql,
      values,
      count: params.get("_summary") === "count" ? 0 : count,
      offset,
      elements,
      includes,
      budget,
      chainHops: [...chainHops.values()],
      terminology: {
        valueSets: [...terminologyRequests.valueSets],
        subsumptions: [...terminologyRequests.subsumptions.values()],
      } satisfies TerminologyRequest,
      bareReferences: [...bareReferences.groups.values()].map(({ targets, ids }) => ({
        targets,
        ids: [...ids],
      })),
    };
  }
  // For Task counts and modification order the listing already has one
  // row per live, visible key. Apply additional conditions against that key
  // without joining the sort term and re-grouping every matching resource.
  // A lateral prefix probe is useful only for row-local checks. Keep
  // candidate-set lookups outside that loop so each runs once per search.
  const intersectText = !!(options?.datedText && options.textReferences &&
    (kind === "Composition" || kind === "Communication") && params.getAll("_content").length + params.getAll("payload-text").length + params.getAll("_text").length === 1 &&
    Array.from(params).some(([code, value]) =>
      /^(sender|subject)(:[A-Z]\w*)?$/.test(code) && value.split(",").every(v =>
        code.includes(":") || /^[A-Z][A-Za-z]+\/[A-Za-z0-9.-]+$/.test(stripLocalBase(v, base) ?? v))));
  const bindTaskTags = kind === "Task" && options?.taskText && options.datedText && options.textReferences &&
    options.taskTextTags && (params.has("_text") || params.has("issue-discovery"))
    ? taskTextTags(params, bind, base) : undefined;
  const candidateSet = !!bindTaskTags || intersectText || Array.from(params.keys()).some(code =>
    code === "_filter" || code === "_list" || code.includes(".") || code.startsWith("_has:"));
  const sort = params.get("_sort") ?? "";
  const compactOrder = sort.split(",").every(item => listingSort(item.replace(/^-/, ""), item.startsWith("-"), options?.taskUpdated));
  // A substring with no complete trigram can visit every GIN entry.
  // Prefer the smaller visible issue listing for that bounded scan.
  const summaryTerms = params.getAll("summary:contains");
  const scanSummary = summaryTerms.length > 0 &&
    !summaryTerms.some(value => alternatives(value).every(([word]) => hasTrigram(word)));
  // Text previews have dedicated candidate plans. Other compact Task
  // orders can use the listing with or without totals, even on deep
  // pages where a recent prefix cannot possibly fill the window.
  const textPreview = params.has("_maxresults") && params.get("_total") === "none" &&
    (params.has("_text") || params.has("issue-discovery") || summaryTerms.length > 0);
  // A workbench union can defer sorting to orderUnion. Its unsorted
  // membership still uses the same visible Task projection.
  const listing = !options?.compartment && kind === "Task" && params.get("_summary") !== "false" &&
    (countOnly || ((compactOrder || (!!branches && !sort)) &&
      (scanSummary || candidateSet || !textPreview)));
  // A count uses the same unique visible root for ordinary and disjunctive
  // searches. Validate specialized predicates with the normal term compiler.
  let grouped = scopeCounts && listing;
  const project = (name: string, value: string) => {
    const predicate = listing ? listingPredicate(name, value, bind, alternatives, bind.taskSpaces, base, bind.taskUpdated) : undefined;
    // Reuse the exact predicate only when every referenced dimension
    // survives aggregation. Other conditions must still see individual keys.
    if (!predicate || (!/^(tracker|field|status|business-status)(:not)?$/.test(name) && name !== "status:missing"))
      grouped = false;
    if (predicate) filter(kind, name, value, Object.assign(() => "?", { base, baseSlot: base ? () => "?" : undefined, budget }));
    return predicate;
  };
  // Only combine terms when they refer to one scalar value. Repeated
  // fields may satisfy different conditions on different elements.
  const field = kind === "Task" ? "summary" : "title";
  const scalar = parameters.some(p => p.code === field && p.type === "string" &&
    p.expression === (kind === "Task" ? "Task.description" : kind + ".title"));
  const titles: string[] = [];
  const titleGroups: {raw:string; words:string[]}[] = [];
  const summaries = listing && scalar ? [] as string[][] : undefined;
  const sets: string[] = [];
  let datedText: DatedText | undefined;
  // For scoped page titles, find the space and author keys first. This
  // avoids fetching every matching title and filtering thousands of pages.
  const referenceSets: PageReference[] = [];
  const scopedTitles = kind === "Composition" && params.has("title:contains");
  let partition: {index:number; arms:string[]} | undefined;
  let orderedIndex = false, covered = true;
  const clauses = listing
    ? ["r.slot=(select active from index_state)", "not r.deleted"]
    : isSystem
    ? ["not r.deleted"]
    : [`r.kind=${bind(kind)}`, "not r.deleted"];
  if (options?.compartment) {
    budget.spend(1);
    const comp = options.compartment;
    const ownerKey = bind(`${comp.type}/${comp.id}`);
    // Require the compartment owner to be live and visible under caller RLS so
    // hidden or deleted owners are indistinguishable from missing owners.
    const ownerVisible = `exists(select from resource owner where owner.key=${ownerKey} and owner.kind=${bind(comp.type)} and not owner.deleted)`;
    const refMatch = (keySlot: string, absSlot?: string) => {
      const rel = `((t.folded_digest=md5(lower(${keySlot}))::uuid and t.value=${keySlot}) or ${versionedReference("t", keySlot)})`;
      if (!absSlot) return rel;
      return `(${rel} or (t.folded_digest=md5(lower(${absSlot}))::uuid and t.value=${absSlot}) or ${versionedReference("t", absSlot)})`;
    };
    if (comp.member === comp.type) {
      clauses.push(`(${ownerVisible} and r.key=${ownerKey})`);
    } else if (comp.member === "*") {
      const absOwnerKey = base ? bind(base + `${comp.type}/${comp.id}`) : undefined;
      const refBranches = Object.entries(practitionerCompartmentParams)
        .filter(([memberType]) => memberType !== comp.type)
        .map(([memberType, codes]) => `(split_part(t.key,'/',1)=${bind(memberType)} and t.code in (${codes.map(bind).join(",")}))`)
        .join(" or ");
      clauses.push(
        `(${ownerVisible} and r.key in (select ${ownerKey}::text collate "C" union all
          select t.key from term t where (${refBranches || 'false'}) and (${refMatch(ownerKey, absOwnerKey)})))`
      );
    } else {
      const codes = practitionerCompartmentParams[comp.member];
      if (!codes) throw new SearchError(`Resource type ${comp.member} is not exposed in the ${comp.type} compartment`);
      const absOwnerKey = base ? bind(base + `${comp.type}/${comp.id}`) : undefined;
      const codeList = codes.map(bind).join(",");
      clauses.push(
        `(${ownerVisible} and exists(select from term t where t.key=r.key and t.code in (${codeList}) and (${refMatch(ownerKey, absOwnerKey)})))`
      );
    }
  }
  // Separate top-level parameters are conjunctive. Intersect independent
  // producers once, before joining the root. Nested ANDs still intersect
  // at their own alias so distinct children cannot satisfy one bracket.
  const taskTags = bindTaskTags?.();
  const rootKeys: Predicate[] = [];
  function add(condition: Predicate) {
    if (typeof condition === "string") clauses.push(condition);
    else rootKeys.push(condition);
  }
  const includes: IncludeRule[] = [],
    sortCodes: string[] = [],
    order: string[] = [];
  let count = 50,
    offset = 0;
  const elements = parseProjection(params);
  const typeClauses = options?.typeFirst && kind === "Composition" ? new Set<number>() : undefined;
  const localChecks = new Map<number,string>();
  const pageSnapshot = kind === "Composition" && /^-date(,_id)?$/.test(sort) &&
    !params.has("_maxresults") && !countOnly && params.get("_total") === "none" &&
    !candidateSet && (scopedTitles || params.has("_text"));
  function ordinary(code: string, value: string) {
    return filter(kind, code, value, bind, "r", {
      pageExclusions: pageSnapshot,
      local: sql => localChecks.set(clauses.length, sql),
      candidates: (sql, dated) => {
        sets.push(sql);
        datedText = dated;
        return "true";
      },
      referenceSets: scopedTitles ? referenceSets : undefined, intersectText, taskTags,
      versionColumn: listing ? "r.version" : undefined,
    });
  }
  const instantRange: string[] = [];
  for (const [code, value] of params) {
    if (!value || value.includes("\0"))
      throw new SearchError("Empty or invalid search parameter");
    if (controls.has(code) && code !== "_elements" && params.getAll(code).length !== 1)
      throw new SearchError("Duplicate search control");
    switch (code) {
      case "_filter": {
        covered = false;
        const expression = booleanFilter(kind, value, bind, listing, summaries);
        filterExtension ??= expression.filterExtension;
        if (!expression.grouped) grouped = false;
        expression.predicates.forEach(add);
        break;
      }
      case "_stoke-excerpt":
        if (value !== "true" || !["Composition", "Task"].includes(kind) ||
            !params.has("_elements") || params.getAll("_text").length + params.getAll("issue-discovery").length !== 1 ||
            countOnly || params.get("_total") !== "none")
          throw new SearchError("Excerpts require a Task or Composition text search with _elements and _total=none");
        break;
      case "_maxresults":
        break;
      case "_count":
      case "_offset":
        if (
          !/^\d+$/.test(value) ||
          Number(value) > (code === "_count" ? 1000 : 2147483647)
        )
          throw new SearchError("Invalid " + code);
        if (code === "_count") count = Number(value);
        else offset = Number(value);
        break;
      case "_contained":
      case "_containedType":
        if (!containedEnabled) throw new SearchError("Unsupported search parameter " + code);
        break;
      case "_elements":
      case "_summary":
        break;
      case "_total":
        if (!["accurate", "none", "estimate"].includes(value))
          throw new SearchError("Unsupported total");
        break;
      case "_sort":
        for (const item of value.split(",")) {
          const { field, param: p, desc } = parseSortItem(parameters, item, order.length);
          let key = "r.key";
          if (listing && !countOnly) key = listingSort(field, desc, options?.taskUpdated)!;
          else if (field === "_lastUpdated" && !countOnly) {
            key = `(select v.recorded from revision v where v.key=r.key and v.version=r.current_version)`;
          } else if (field !== "_id" && !countOnly) {
            // One join regardless of sort depth. Aggregate after filtering the
            // candidate IDs, using each repeated field's own extremum.
            // Date-ordered title previews can read the projected stamp
            // directly, without a bound parameter for the date term.
            const temporal = temporalCodes.includes(field);
            const code = temporal ? "'" + field + "'" : bind(field);
            sortCodes.push(code);
            const expression = sortExpression(kind, p, desc, bind, temporal);
            key = `${
              desc ? "max" : "min"
            }(${expression}) filter (where s.code=${code})`;
          }
          order.push(`${key} ${desc ? "desc" : "asc"} nulls last`);
        }
        break;
      case "_type": {
        if (!isSystem) throw new SearchError("Unsupported search parameter " + code);
        const list = value.split(",");
        if (list.length > 1000 || list.some((t) => !kinds.has(t)))
          throw new SearchError("Unsupported resource type");
        if (options?.compartment && list.some(t => !Object.hasOwn(practitionerCompartmentParams, t)))
          throw new SearchError("Unsupported resource type in Practitioner compartment");
        const unique = [...new Set(list)];
        clauses.push(
          unique.length === 1
            ? `r.kind=${bind(unique[0])}`
            : `r.kind=any(string_to_array(${bind(unique.join(","))},','))`
        );
        break;
      }
      case "_include":
      case "_revinclude":
      case "_include:iterate":
      case "_revinclude:iterate": {
        addIncludes(includes, budget, kind, code, value);
        break;
      }
      default:
        // Appointment.start is a single instant. Combine both bounds on one
        // term, never on repeating fields where different values can match.
        if (kind === "Appointment" && code === "date" && !value.includes(",")) {
          const condition = compareDate(value, "'date'", bind, "instant", false, bind.now);
          if (!condition) throw new SearchError("Invalid date comparison");
          instantRange.push(condition);
        } else {
          if (scalar && code === field + ":contains") {
            grouped = false;
            const choices = alternatives(value);
            if (summaries && choices.every(parts => parts.length === 1)) {
              summaries.push(choices.map(([word]) => word));
              covered = false;
              break;
            }
            if (kind === "Composition" && choices.length > 1 && choices.every(parts => parts.length === 1)) {
              titleGroups.push({raw: value, words: [...new Set(choices.map(([word]) => word))]});
              covered = false;
              break;
            }
            if (choices.length === 1 && choices[0].length === 1) {
              titles.push(choices[0][0]);
              covered = false;
              break;
            }
          }
          if (code === "type") typeClauses?.add(clauses.length);
          const projected = project(code, value);
          if (!projected || projected.unordered) covered = false;
          if (projected?.ordered) orderedIndex = true;
          if (projected?.partitions && !partition)
            partition = {index: clauses.length, arms: projected.partitions};
          add(projected?.condition ?? ordinary(code, value));
        }
    }
  }
  let relation = listing ? "task_listing" : "resource";
  let orderedTitle: string | undefined;
  let pageTitle: string | undefined;
  let pageKeys: string | undefined;
  let taskTitle: string | undefined;
  const orderedPages = kind === "Composition" && /^-date(,_id)?$/.test(sort) &&
    (params.has("_maxresults") || (pageSnapshot && options?.indexedPageTitles)) &&
    params.get("_total") === "none" && !candidateSet && !sets.length;
  // Preserve independent OR groups without multiplying probes across
  // groups. Outside a date-ordered title search, use the ordinary set plan.
  if (!orderedPages) {
    for (const group of titleGroups) add(ordinary("title:contains", group.raw));
  }
  if (titles.length || (orderedPages && titleGroups.length)) {
    // Put indexable words first. title_hits can combine their GIN probes
    // and still check short words on the same row.
    titles.sort((a,b) => Number(hasTrigram(b))-Number(hasTrigram(a)) || b.length-a.length || (a < b ? -1 : a > b ? 1 : 0));
    if (orderedPages) {
      // Keep full-text and graph searches on the candidate path.
      const slots = titles.map(w => bind(w));
      const contains = (slot: string) => `strpos(s.title,${fold(slot, bind)})>0`;
      pageTitle = [
        ...slots.map(contains),
        ...titleGroups.map(({words}) => "(" + words.map(bind).map(contains).join(" or ") + ")"),
      ].join(" and ");
      // title_hits accepts conjunctions only. For disjunctions test the
      // compact, visible listing directly, including on deep pages.
      if (!referenceSets.length && !titleGroups.length && options?.indexedPageTitles && hasTrigram(titles[0])) {
        pageKeys = `public.title_hits('page',${slots[0]},0,array[${slots.slice(1).join(",")}]::text[],$1)`;
      }
    } else {
      const name = bind(field), slots = titles.map(w => bind(w));
      const checks = slots.map(s => `strpos(${fold("t.value", bind)},${fold(s, bind)})>0`).join(" and ");
      const localTitle = `exists(select from term t where t.key=r.key and t.code=${name} and ${checks})`;
      if (referenceSets.length) clauses.push(localTitle);
      else {
        // Check the scalar string before fetching the resource or any
        // other search terms in an ordered preview. Keep repeated text
        // and narrative predicates in their own row-local checks.
        orderedTitle = `join lateral (select t.key from term t
          where t.key=s.key and t.code=${name} and ${checks} limit 1) matched on true`;
        // A shared title index can return thousands of pages for a forms query.
        // Discard unrelated types before probing the resource primary key.
        const args = `${name},${slots[0]},0,array[${slots.slice(1).join(",")}]::text[],$1`;
        if (kind === "Task" && !sets.length && hasTrigram(titles[0]))
          taskTitle = `public.title_hits(${args})`;
        sets.push(`select k collate "C" from public.title_keys(${args}) as keys(k)`);
      }
    }
  }
  // Combine text matches once. Independent ANY arrays can make PostgreSQL
  // step through every key from one set for each candidate in another.
  // The ordered prefix plan uses the row-local checks recorded above.
  // The ordered title path applies reference sets to the listing itself.
  if (!pageTitle) sets.push(...referenceSets.map(set => set.keys));
  const setClause = clauses.length;
  let rootDates: DatedText | undefined;
  if (rootKeys.length || (branches && sets.length)) {
    // Chains, _filter and unions do not need per-row prefix checks.
    for (const keys of sets) rootKeys.push({ keys });
    const combined = combine("r", "and", rootKeys);
    if (typeof combined !== "string") rootDates = combined.dated;
    clauses.push(conditionFor("r", combined));
  } else if (sets.length) {
    localChecks.set(clauses.length, "true");
    const keys = sets.join(" intersect ");
    clauses.push(taskTags ? `r.key in (${keys})` : `r.key = any(array(${keys}))`);
  }
  if (instantRange.length) {
    clauses.push(`r.key in (select t.key from term t where t.code='date'
      and t.date_low is not null and ${instantRange.join(" and ")} offset 0)`);
  }
  if (branches) {
    // EXISTS filters select from a unique resource key, so overlapping
    // alternatives contribute once, before the snapshot limit or sorting.
    if (!branches.length) throw new SearchError("Expected a branch");
    const predicates = branches.map((branch) => {
      if (
        !branch.size ||
        branch.getAll(childParam).length > 1 ||
        (branch.has(childParam) && branches.length !== 1)
      )
        throw new SearchError(
          "Expected one nonempty search, or independent branches"
        );
      const residual = Array.from(branch).filter(([name, v]) => !common.has(name, v));
      if (!residual.length) return "true";
      return combine("r", "and", residual.map(([name, v]) => {
        if (!v || (controls.has(name) && name !== childParam))
          throw new SearchError("Branches require nonempty filters only");
        if (summaries && name === "summary:contains" && !v.includes("\0")) {
          const choices = alternatives(v);
          if (choices.every(parts => parts.length === 1)) {
            grouped = false;
            return "(" + choices.map(([word]) => listingComparison("summary", "co", word, bind)).join(" or ") + ")";
          }
        }
        return project(name, v)?.condition ?? filter(kind, name, v, bind, "r", { versionColumn: listing ? "r.version" : undefined });
      }));
    });
    clauses.push(conditionFor("r", combine("r", "or", predicates)));
  }
  // An embedded preview never follows a cursor. Only omit the full result
  // snapshot when the caller explicitly bounds the entire search.
  const bounded = params.has("_maxresults");
  const pageTotal = bounded && params.get("_total") === "accurate";
  if (bounded && (branches || countOnly ||
      params.has("_facet") || (!pageTotal && params.get("_total") !== "none") ||
      params.get("_maxresults") !== String(count)))
    throw new SearchError("Expected one bounded page with _maxresults=_count and explicit _total=none or accurate");
  // These dates are singular and missing dates sort last. Probe a bounded
  // ordered prefix before filtering (templates and drafts can cluster).
  // LATERAL keeps each check keyed. If the prefix cannot fill the page,
  // the caller runs the complete plan, including undated resources.
  const indexedDate = (kind === "Task" && /^-modified(,_id)?$/.test(sort)) ||
    (kind === "Communication" && /^-sent(,_id)?$/.test(sort)) ||
    (kind === "Composition" && /^-date(,_id)?$/.test(sort));
  // Most selective text probes miss a recent prefix. Limit speculative
  // work to a few pages before falling back to the complete candidate set.
  const textPrefix = 128;
  const prefixSize = Math.max(sets.length ? textPrefix : 512, count * 4);
  let leading: string | undefined;
  const recentOrder = !pageTitle && bounded && !pageTotal && indexedDate &&
    !candidateSet && !referenceSets.length;
  // A completely grouped predicate is row-local too. Its exact count
  // can be fetched independently if the prefix supplies the full page.
  const groupedWindow = grouped && bounded && indexedDate && params.has("_filter");
  const unfilteredListingOrder =
    listing && !partition && !sets.length && !branches && !summaries?.length && !rootKeys.length && clauses.length === 2;
  if ((recentOrder || groupedWindow) && listing && !orderedIndex && !unfilteredListingOrder && relation === "task_listing" &&
      !summaries?.length && !sets.length && offset + count <= prefixSize) {
    // Probe the same ordered date prefix for compact Task queries. Bind
    // filters to listing rows, so a miss can use that same relation for
    // the complete order without regrouping generic terms.
    leading = `select r.key,r.version${pageTotal ? ",s.date_low" : ""}
      from (select key,date_low from term where code='modified' and date_low is not null
            and key like 'Task/%' order by date_low desc,key limit ${prefixSize}) s
      join lateral (select r.key,r.version from task_listing r
                    where r.key=s.key and ${clauses.join(" and ")} offset 0) r on true
      order by s.date_low desc,s.key limit ${count} offset ${offset}`;
  }
  if (recentOrder && !listing && offset + count <= prefixSize) {
    // A batch of templates can fill the recent window before any page
    // is tested. Apply the same type predicates to visible keys in date
    // order. Bound the cheap walk separately from the narrative checks.
    const early: string[] = [], remaining: string[] = [];
    clauses.forEach((clause, i) => {
      if (sets.length && typeClauses?.has(i)) early.push(clause);
      else remaining.push(localChecks.get(i) ?? clause);
    });
    const byDate = `select key,date_low from term where code=${sortCodes[0]} and date_low is not null and key like $1 || '/%'
                    order by date_low desc,key`;
    // Contextual discovery also tokenizes the workgroup and specification
    // for each inspected title. Sample fewer rows before widening that scan.
    const sample = params.has("issue-discovery") && prefixSize === textPrefix
      ? Math.max(64, offset + count) : prefixSize;
    const dates = byDate + " limit " + (early.length ? Math.max(512, sample) : sample);
    const recent = early.length
      ? `select r.key,r.date_low from (${dates}) r
         cross join lateral (select 1 where ${early.join(" and ")} offset 0) eligible
         order by r.date_low desc,r.key limit ${sample}`
      : dates;
    const probe = (source: string, columns: string, gate = "") => `select r.key,r.current_version as version${columns}
       from (${source}) s
       ${orderedTitle ?? ""}
       join lateral (select r.key,r.current_version from resource r
                     where r.key=${orderedTitle ? "matched" : "s"}.key and ${remaining.join(" and ")} offset 0) r on true
       ${gate} order by s.date_low desc,s.key`;
    const needed = count + offset;
    if (kind === "Task" && (params.has("_text") || params.has("issue-discovery")) && !orderedTitle && prefixSize === textPrefix && count > 0) {
      // A nearly full page can be much cheaper to finish in date order
      // than to sort every matching posting. Widen once when the observed
      // density could fill the window within the budget. Only the complete
      // ordered page is conclusive. Both passes run on one SQL snapshot.
      const budgetRows = 4 * prefixSize;
      const tail = byDate + " limit " + (budgetRows - sample) + " offset " + sample;
      const threshold = Math.ceil(needed * sample / budgetRows);
      const gate = `where (select count(*) from first_hits) between ${threshold} and ${needed - 1}`;
      leading = `with first_hits as materialized (${probe(recent,",s.date_low")} limit ${needed})
        select key,version from (
          select * from first_hits
          union all (${probe(tail,",s.date_low",gate)} limit ${needed})
        ) w order by date_low desc,key limit ${count} offset ${offset}`;
    } else leading = `${probe(recent,"")} limit ${count} offset ${offset}`;
  }
  const idOrder = sort === "" || sort === "_id" || sort === "-_id";
  // With only kind = $1, an ordered LIMIT may walk the primary key from
  // the first resource type until it reaches this type. Seek directly to
  // its C-collated interval. The Task listing already has a single type.
  if (!isSystem && !listing && bounded && idOrder) {
    clauses.push("r.key >= ($1 || '/')", "r.key < ($1 || '0')");
  }
  order.push("r.key");
  const sorting = sortCodes.length
    ? `left join term s on s.key=r.key and s.code in (${sortCodes.join(",")})`
    : "";
  const slimSummary = Boolean(
    listing &&
    !countOnly &&
    summaries?.length &&
    summaries.every((g) => g.length === 1) &&
    summaries.some((g) => hasTrigram(g[0])) &&
    clauses.length === 2 &&
    !sets.length &&
    !branches &&
    !rootKeys.length &&
    !partition &&
    !sortCodes.length &&
    (sort === "" || /^-?(modified|_id)(,-?(modified|_id))*$/.test(sort)),
  );
  if (summaries?.length && !slimSummary) relation = summaryListing(summaries, bind, bind.foldedStrings);
  const columns = listing ? "r.key,r.version" : "r.key,r.current_version as version";
  const from = (conditions: string[]) => `from ${relation} r ${sorting} where ${conditions.join(" and ")} ${sorting ? "group by r.key" : ""}`;
  const split = partition?.arms.map(arm => from(clauses.map((c,i) => i === partition!.index ? arm : c)));
  // Separate the singleton tracker seek from the repeated-reference
  // fallback so the planner can use the tracker index for each sort.
  // For accurate, bounded pages an ordered seek can stop early. The
  // optional ordering indexes start with a singleton tracker. Additional
  // sort fields (other than the implicit key) still need the full order.
  const primary = sort.replace(/,_id$/, "");
  const textOrder = options?.taskTextOrders && (primary === "summary" || primary === "identifier");
  const orderedColumn = primary === "-modified" ? "r.modified"
    : primary === "-_lastUpdated" && options?.taskUpdated && unfilteredListingOrder ? "r.updated_at"
    : split && grouped && !params.get("tracker")?.includes(",") &&
      (textOrder || (options?.taskOrders && ["priority-order", "status-order", "-authored-on", "due"].includes(primary)))
    ? listingSort(primary.replace(/^-/, ""), primary.startsWith("-"), options?.taskUpdated) : undefined;
  const seek = pageTotal && covered && !!orderedColumn && (orderedIndex || unfilteredListingOrder);
  const counts = grouped && (countOnly || seek || (leading && pageTotal))
    ? "from task_counts r where " + clauses.join(" and ")
    : undefined;
  const groupedTotal = counts && `select coalesce(sum(weight),0)::text as total ${counts}`;
  if (leading && pageTotal && groupedTotal)
    leading = `select p.key,p.version,case when count(*) over()=${count} then (${groupedTotal}) end as total
      from (${leading}) p order by p.date_low desc,p.key`;
  const source = split && orderedIndex && covered
    ? "from (" + split.map(s => "select r.* " + s).join(" union all ") + ") r"
    : from(clauses);
  const totalColumn = pageTotal ? ",count(*) over() as total" : "";
  const limit = bounded ? ` limit ${count} offset ${offset}` : "";
  const slimSource = slimSummary
    ? `from ${summaryHits(summaries!.map(([word]) => word), bind, bind.foldedStrings)} r`
    : undefined;
  // An ordered index can stop at the page boundary. Count independently
  // in the same snapshot, reusing the compiled filters and bindings. Split
  // at most one disjoint OR to bound the number of ordered scans.
  let sql = `select ${columns}${totalColumn} ${slimSource ?? source} order by ${order.join(",")}${limit}`;
  // When the recent prefix missed, put visible text candidates in date
  // order before probing the rest of the filters. A lateral lookup keeps
  // those probes lazy. The left join preserves missing dates, and grouping
  // keeps one hit per key even for overlapping postings.
  // A fully fused set already carries every matching document's date.
  // Use it directly even when a graph/filter prevents a prefix probe.
  if (!listing && ((recentOrder && sets.length) || (rootDates && indexedDate && bounded && !pageTotal))) {
    const remaining = clauses.filter((_, i) => i !== setClause);
    // Single-source projections already have the sort instant. DISTINCT
    // keeps multiple matching payloads on one Communication from consuming
    // more than one position. Intersections still use the general term join.
    const dated = rootDates ?? (sets.length === 1 ? datedText : undefined);

    // Fold repeated payloads in the requested order. DISTINCT ON lets
    // PostgreSQL stream adjacent duplicates from the sort instead of
    // hashing the entire match set and then sorting the surviving rows.
    const datedKeys = (source: string) =>
      `select distinct on (stamp,hit_key collate "C") hit_key collate "C" as key, stamp from ${source}`;
    const candidates = taskTitle
      ? `select hit_key collate "C" as key, modified as stamp, version from ${taskTitle}`
      : dated ? datedKeys(dated.exact)
      // Task dates are already maintained in the visible listing. A
      // semijoin returns at most one row per key even with repeated hits.
      : kind === "Task" ? `select l.key,l.modified as stamp from task_listing l
            where l.key in (${sets.join(" intersect ")})`
      // A set-returning lookup hides actual cardinality from the planner.
      // Probe dates for sparse hits. For a broad set, read the visible
      // dates once. Both left joins preserve undated hits and duplicate
      // matches collapse before pagination. Only one arm executes.
      : `with matches(key) as materialized (${sets.join(" intersect ")}),
            size as materialized (select exists(select from matches offset 4096) as broad)
          select k.key,max(t.date_low) as stamp from matches k
            left join term t on t.key=k.key and t.code=${sortCodes[0]}
            where not (select broad from size) group by k.key
          union all
          select k.key,max(t.date_low) as stamp from matches k
            left join (select key,date_low from term where code=${sortCodes[0]}
              and date_low is not null and key like $1 || '/%' offset 0) t on t.key=k.key
            where (select broad from size) group by k.key`;
    if (taskTitle) remaining.push("r.current_version=s.version");
    const ordered = (source: string, checks: string[], bound = "") =>
      `select r.key,r.current_version as version
       from (${source} order by stamp desc nulls last,key ${bound} offset 0) s
       join lateral (select r.key,r.current_version from resource r
                     where r.key=s.key and ${checks.join(" and ")} offset 0) r on true
       order by s.stamp desc nulls last,s.key${limit}`;
    sql = ordered(candidates, remaining);
    // The positional GIN recheck can fetch a TOAST vector for every
    // document containing the words. Rank the all-words superset first,
    // then check exact positions on one payload of each visible key.
    // Limit random reads on a rare phrase. A short page always retries
    // with the complete positional lookup, in this same snapshot.
    // Page narratives are large. On a longer results window, checking
    // more candidates can avoid thousands of positional rechecks. Short
    // comment payloads cost much less to recheck via the complete index.
    const probe = kind === "Composition" && offset + count > 16 ? 512 : 128;
    if (recentOrder && options?.textMonths && options.pageReferences && dated?.recent && offset + count <= textPrefix) {
      // A short prefix always retries in the same snapshot. No cutoff
      // applies to stable pages, totals, or the complete fallback.
      leading = ordered(datedKeys(dated.recent), remaining);
    } else if (dated?.recheck && offset + count <= probe) {
      leading = ordered(datedKeys(dated.candidates),
        [...remaining, dated.recheck], "limit " + probe);
    }
  }
  // For a full snapshot PostgreSQL must sort all hits. Reuse the date
  // from the posting instead of joining and grouping the generic date
  // term for every match. Keep the date-ordered lateral probes for small
  // bounded windows, where limits let the executor stop early.
  if (pageSnapshot && sets.length === 1 && datedText && !referenceSets.length && !rootKeys.length) {
    const remaining = clauses.filter((_, i) => i !== setClause);
    sql = `select r.key,r.current_version as version
      from resource r join (select distinct hit_key collate "C" as key,stamp from ${datedText.exact}) s on s.key=r.key
      where ${remaining.join(" and ")} order by s.stamp desc nulls last,s.key`;
  }
  if (pageTitle) {
    // Iterate visible titles in date order, applying all other filters to
    // the current version before LIMIT. Missing dates sort last as usual.
    const ordered = (source: string, test: string) => !bounded ? `select r.key,r.current_version as version
      from ${source} s join resource r on r.key=s.key and r.current_version=s.version
      where ${test} and ${clauses.join(" and ")} order by s.stamp desc nulls last,s.key` : `select r.key,r.current_version as version
      from ${source} s
      join lateral (select r.key,r.current_version from resource r
                    where r.key=s.key and r.current_version=s.version and ${clauses.join(" and ")} offset 0) r on true
      where ${test}
      order by s.stamp desc nulls last,s.key${limit}`;
    // Reduce by visible references and title on the compact listing before
    // checking other terms. IN avoids duplicate rows from repeating authors.
    // OFFSET 0 keeps the lateral checks above the ordered candidates. Only
    // the outer query may skip or limit matches.
    if (referenceSets.length) {
      // Each repeated parameter is an independent disjunction. A pinned
      // query or mixed alternative keeps its complete term comparison.
      const checks = [pageTitle], fallback: string[] = [];
      for (const set of referenceSets) {
        if (!options?.pageReferences || !set.referenceTags) fallback.push(set.keys);
        else if (set.code === "subject") checks.push(`s.subject_ref in (${set.referenceTags})`);
        else checks.push(`s.author_refs && array[${set.referenceTags}]::text[]`);
      }
      if (fallback.length) checks.push(`s.key in (${fallback.join(" intersect ")})`);
      sql = ordered(`(select s.key,s.version,s.stamp from composition_listing s
        where ${checks.join(" and ")}
        order by s.stamp desc nulls last,s.key offset 0)`, "true");
    } else if (pageKeys && offset < 512) {
      // Try a recent prefix for unscoped trigram terms. A partial page
      // needs the complete indexed fallback, even when it returned hits.
      if (bounded) leading = ordered(`(select * from composition_listing order by stamp desc nulls last,key limit ${Math.max(2048,prefixSize)})`, pageTitle);
      sql = ordered(`(select hit_key collate "C" as key,version,modified as stamp from ${pageKeys}
        order by stamp desc nulls last,key offset 0)`, "true");
    } else sql = ordered("composition_listing", pageTitle);
  }
  if (seek) {
    // Only the singleton tracker arm can seek by text. Split it by the
    // same byte budget as task-orders.sql. The overflow arm still sorts by
    // the complete value, including its original collation and null order.
    const length = `coalesce(octet_length(${orderedColumn}),0)`;
    const sources = textOrder && split
      ? [
          ...split.slice(0, -1).flatMap(arm => [arm + " and " + length + "<=512", arm + " and " + length + ">512"]),
          split.at(-1)!,
        ]
      : split ?? [source];
    const total = groupedTotal ? `(${groupedTotal})` : sources.map(s => `(select count(*) ${s})`).join(" + ");
    const sortBy = `order by ${order.join(",")}`;
    const limitRows = count + offset;
    // Avoid a separate aggregation on small trackers. If the combined
    // preview has fewer rows than the per-arm bound, neither arm was
    // truncated. Otherwise use the exact scoped count in this snapshot.
    const probe = groupedTotal && split && limitRows <= prefixSize ? prefixSize + 1 : 0;
    const rows = sources.map(s => `(select ${columns},${orderedColumn} ${s} ${sortBy} limit ${probe || limitRows})`).join(" union all ");
    const size = probe ? `case when count(*) over() < ${probe} then count(*) over()::text else ${total} end` : total;
    sql = `select ${columns},${size} as total from (${rows}) r ${sortBy}${limit}`;
  }
  return {
    // Only result controls are safe here. A new predicate or include must
    // use the general snapshot path until its history can be reconstructed.
    idOrder: !isSystem && !options?.compartment && !branches && !countOnly && idOrder &&
      [...params.keys()].every(k => ["_sort","_total","_count","_offset","_elements","_summary",...(containedEnabled ? ["_contained"] : [])].includes(k))
        ? (sort === "-_id" ? "desc" : "asc") : undefined,
    leading, bounded, pageTotal, filterExtension,
    listingSource: listing ? source : undefined,
    counts, groupedTotal,
    countKeys: countOnly ? `select r.key ${source}` : undefined,
    overflowCount: pageTotal && offset ? groupedTotal ?? `select count(*) as total from (select ${columns} ${slimSource ?? source}) matches` : undefined,
    containedType: undefined as "container" | "contained" | undefined,
    sql,
    values,
    count: params.get("_summary") === "count" ? 0 : count,
    offset,
    elements,
    includes, budget,
    chainHops: [...chainHops.values()],
    terminology: {
      valueSets: [...terminologyRequests.valueSets],
      subsumptions: [...terminologyRequests.subsumptions.values()],
    } satisfies TerminologyRequest,
    bareReferences: [...bareReferences.groups.values()].map(({ targets, ids }) => ({
      targets,
      ids: [...ids],
    })),
  };
}
