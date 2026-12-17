import type { TransactionSQL } from "bun";
import type { Hit } from "./hits";
import {
  SearchError,
  type TraversalBudget,
  type IncludeRule,
} from "./traversal";

export type Edges = {
  sources: Map<string, string[]>;
  iterations?: Map<string, string[]>;
  count: number;
};

function append(map: Map<string, string[]>, key: string, reference: string) {
  const refs = map.get(key);
  if (refs) refs.push(reference);
  else map.set(key, [reference]);
}

// Pin links for the whole search under the original reader's RLS snapshot.
// Keep direct-only edges separate. A match on page two may also be an
// include on page one, where only iterative rules can expand it.
export async function pinGraph(
  tx: TransactionSQL,
  hits: Hit[],
  rules: IncludeRule[],
  heads: Map<string, number>,
  budget: TraversalBudget,
  basePrefix = "",
): Promise<Edges> {
  const sources = new Map<string, string[]>();
  const iterations = new Map<string, string[]>();
  const seen = new Set(hits.map((h) => h.key));
  let count = 0;
  let frontier = hits;
  for (let depth = 1; frontier.length; depth++) {
    const next: Hit[] = [];
    // Check a complete frontier before issuing SQL. A wide wildcard can
    // exceed the probe budget even when none of the lookups would match.
    const steps = [];
    for (const rule of rules) {
      if (depth > 1 && !rule.iterate) continue;
      const type = rule.reverse ? rule.target : rule.source;
      const targets = rule.targets;
      const active = type
        ? frontier.filter((h) => h.key.startsWith(type + "/"))
        : targets
          ? frontier.filter(h => targets.includes(h.key.split("/", 1)[0]))
          : frontier;
      if (!active.length) continue;
      // Round one was already charged during grammar validation.
      if (depth > 1) budget.spend(depth);
      budget.probe(active.length, rule.reverse);
      steps.push({ rule, active });
    }
    for (const { rule, active } of steps) {
      const keys = JSON.stringify(active);
      const limit = 100001 - count;
      // A reverse reference must name the requested head or explicitly
      // name its version. Probe the existing code + digest index for both.
      // Keep the digest on the input side of RLS. LATERAL with OFFSET 0
      // prevents a merge join that reads every posting for a code before
      // testing the digest. Check the full value as well as its digest.
      const baseLen = basePrefix.length + 1;
      const rows = rule.reverse
        ? await tx`
        select hit.key as source, r.key as ref, r.current_version
        from jsonb_to_recordset(${keys}::text::jsonb) hit(key text, version integer)
        cross join lateral (
          select val as value from (values
            (hit.key),
            (hit.key||'/_history/'||hit.version::text),
            (case when ${basePrefix}<>'' then ${basePrefix}||hit.key end),
            (case when ${basePrefix}<>'' then ${basePrefix}||hit.key||'/_history/'||hit.version::text end)
          ) raw(val) where val is not null
        ) raw
        cross join lateral (
          select raw.value,md5(lower(raw.value))::uuid as digest offset 0
        ) edge
        cross join lateral (
          select key from term
          where code=${rule.code} and folded_digest=edge.digest
            and term.value=edge.value
          offset 0
        ) t
        cross join lateral (
          select key,current_version from resource
          where key=t.key and kind=${rule.source} and not deleted
          offset 0
        ) r
        order by hit.key collate "C",r.key limit ${limit}`
        : await tx`
        select hit.key as source,t.local as ref,r.current_version
        from jsonb_to_recordset(${keys}::text::jsonb) hit(key text)
        cross join lateral (
          select local,ordinal,split_part(local,'/_history/',1) collate "C" as target
          from (
            select ordinal,
              case when ${basePrefix}<>'' and starts_with(value,${basePrefix})
                then substring(value from ${baseLen}) else value end as local
            from term where key=hit.key collate "C" and code=${rule.code}
          ) normalized
          offset 0
        ) t
        cross join lateral (
          select current_version from resource r where r.key=t.target
            and (${rule.target ?? null}::text is null or r.kind=${rule.target ?? null})
            and (not r.deleted or t.local<>r.key) offset 0
        ) r
        order by hit.key collate "C",t.ordinal limit ${limit}`;
      count += rows.length;
      if (count > 100000)
        throw new SearchError("Include graph exceeds edge budget", 422);
      for (const { source, ref, current_version: version } of rows) {
        heads.set(ref, version);
        append(rule.iterate ? iterations : sources, source, ref);
        const [key, requested] = ref.split("/_history/");
        // The index only describes current revisions. Return a historical
        // target as requested without accidentally following today's links.
        if (requested !== undefined && ref !== key + "/_history/" + version)
          continue;
        if (seen.has(key)) continue;
        seen.add(key);
        next.push({ key, version });
      }
    }
    frontier = next;
  }
  return { sources, iterations, count };
}

// A separate page-local walk avoids materializing the transitive closure
// per match (quadratic for shared or cyclic graphs).
export function pageReferences(
  edges: Edges,
  heads: Map<string, number>,
  hits: Hit[],
) {
  const refs = new Set<string>();
  const keys = new Set(hits.map((h) => h.key));
  for (const key of keys) {
    for (const ref of edges.sources.get(key) ?? []) refs.add(ref);
    for (const ref of edges.iterations?.get(key) ?? []) refs.add(ref);
  }
  if (edges.iterations?.size) {
    for (const ref of refs) {
      const [key, requested] = ref.split("/_history/");
      if (
        requested !== undefined &&
        ref !== key + "/_history/" + heads.get(ref)
      )
        continue;
      if (keys.has(key)) continue;
      keys.add(key);
      for (const target of edges.iterations.get(key) ?? []) refs.add(target);
    }
  }
  return refs;
}

// Resolve a direct forward include from just the source revisions on
// this page. The term index describes heads at the current snapshot.
export async function pinPage(
  tx: TransactionSQL,
  hits: Hit[],
  rules: IncludeRule[],
  included: Map<string, number>,
  mode: "indexed" | "extract",
  basePrefix = "",
): Promise<Edges | undefined> {
  // Combine ordinary forward rules into one probe regardless of how
  // many reference fields are requested, preserving original term order.
  const codes = JSON.stringify(rules.map((r) => r.code));
  const keys = JSON.stringify(hits.map((h) => h.key));
  const baseLen = basePrefix.length + 1;
  // Pair each optional target with its own code. A global list of
  // permitted types would cross-match unrelated fields on the same row.
  const typed = rules.some(r => r.target)
    ? tx`and exists (
        select 1 from jsonb_to_recordset(${JSON.stringify(rules.map(({code, target}) => ({code, target})))}::text::jsonb) f(code text,target text)
        where f.code=t.code and (f.target is null or f.target=split_part(t.local,'/',1))
      )`
    : tx``;
  // Compute the target on the visible term side of the join.
  // Inside resource RLS, split_part cannot be pushed into an
  // index condition. The two probes must stay keyed.
  const references = tx`
    from jsonb_array_elements_text(${keys}::text::jsonb) as hit(key)
    cross join lateral (
      select key,code,local,ordinal,split_part(local,'/_history/',1) collate "C" as target
      from (
        select key,code,ordinal,
          case when ${basePrefix}<>'' and starts_with(value,${basePrefix})
            then substring(value from ${baseLen}) else value end as local
        from term where key=hit.key collate "C"
          and code=any(array(select jsonb_array_elements_text(${codes}::text::jsonb)))
      ) normalized
      offset 0
    ) t
    cross join lateral (
      select current_version from resource r
      where r.key=t.target
        and (not r.deleted or t.local<>r.key)
      ${typed}
      offset 0
    ) r`;
  // Retain edge order for this response so whole source bodies can
  // travel verbatim over HTTP without parsing the references again.
  if (mode === "indexed") {
    const rows =
      await tx`select t.key as source,t.local as key,r.current_version
    ${references}
    order by t.key,t.ordinal limit 100001`;
    if (rows.length <= 100000) {
      const sources = new Map<string, string[]>();
      for (const row of rows) {
        included.set(row.key, row.current_version);
        append(sources, row.source, row.key);
      }
      return { sources, count: rows.length };
    }
  }
  // For high fan-out, keep only distinct targets. Recover the
  // original reference order from each pinned page as it is read.
  const targets = await tx`select distinct t.local as key,r.current_version
    ${references}
    limit 100001`;
  if (targets.length > 100000)
    throw new SearchError("Too many included resources", 422);
  for (const t of targets) included.set(t.key, t.current_version);
}

// A concurrent commit may have replaced both the indexed source links
// and target heads. Use references from the original source bodies and the
// same top-level XID boundary as history. A tombstone ends the search for
// an unversioned reference, rather than exposing an older live revision.
export async function headsAt(
  tx: TransactionSQL,
  refs: Set<string>,
  visibility: string,
) {
  // Keep split_part on the input side of the RLS boundary. OFFSET 0
  // prevents flattening it into a non-indexable predicate on revision.
  const rows = await tx`
    select ref.value, v.version
    from (
      select value, split_part(value,'/_history/',1) collate "C" as target
      from jsonb_array_elements_text(${JSON.stringify([...refs])}::text::jsonb) item(value)
      offset 0
    ) ref
    cross join lateral (
      select version, body is null as deleted
      from revision
      where key=ref.target
        and (key=ref.value or key||'/_history/'||version::text=ref.value)
        and pg_visible_in_snapshot(written_by,${visibility}::pg_snapshot)
      order by version desc limit 1
    ) v
    where not v.deleted
    limit 100001`;
  if (rows.length > 100000)
    throw new SearchError("Too many included resources", 422);
  const heads = new Map<string, number>();
  for (const r of rows) heads.set(r.value, r.version);
  return heads;
}
