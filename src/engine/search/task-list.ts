import { presentException } from "./task-terms";
import { stripLocalBase } from "./traversal";

// Repeated token fields use their own extremum for each direction.
// Return only fixed SQL identifiers. Unknown sorts use the term compiler.
export function listingSort(field: string, desc: boolean, taskUpdated = false) {
  switch (field) {
    case "_id": return "r.key";
    case "modified": return "r.modified";
    case "_lastUpdated": return taskUpdated ? "r.updated_at" : undefined;
    case "authored-on": return "r.created_at";
    case "due": return "r.due_at";
    case "priority-order": return "r.priority_rank";
    case "status-order": return "r.status_rank";
    case "summary": return "r.summary";
    case "code": return desc ? "r.code_max" : "r.code_min";
    case "identifier": return desc ? "r.identifier_max" : "r.identifier_min";
  }
}

// Only replace predicates whose semantics are exactly represented in the
// listing. Other conditions use the ordinary term compiler on the same key.
type ListingPredicate = {
  condition: string;
  ordered?: boolean;
  unordered?: boolean;
  partitions?: string[];
};

export function listingPredicate(name: string, value: string, bind: (s: string) => string, alternatives: (s:string) => string[][], taskSpaces = false, base?: string, taskUpdated = false): ListingPredicate | undefined {
  if (taskSpaces && (name === "space" || name === "space:not")) {
    const refs = value.split(",").map(ref => stripLocalBase(ref, base) ?? ref);
    if (refs.every(ref => spaceRef.test(ref))) {
      const expanded = [...new Set(base ? refs.flatMap(ref => [ref, base + ref]) : refs)];
      const match = expanded.length <= 2
        ? `r.spaces && array[${expanded.map(bind)}]::text[]`
        : `r.spaces && string_to_array(${bind(expanded.join("\n"))},E'\\n')`;
      return {condition: name === "space" ? match : "not (" + match + ")"};
    }
  }
  // Negation complements the complete positive match, including missing
  // values and multi-valued rows. Positive partitions cannot be reused.
  if (name === "tracker:not" || name === "field:not") {
    const match = listingMatch(name.slice(0, -4), value, bind, alternatives, base);
    if (match) return {condition: `(${match.condition}) is not true`};
    return;
  }
  if (name.endsWith(":missing") && (value === "true" || value === "false")) {
    const condition = listingPresence(name.slice(0, -8), value === "false", bind, taskUpdated);
    return condition ? {condition} : undefined;
  }
  return listingMatch(name, value, bind, alternatives, base);
}

const complexListingFields = new Set(["tracker", "business-status", "code", "identifier"]);
function listingPresence(field: string, present: boolean, bind: (s: string) => string, taskUpdated = false) {
  const column = listingSort(field, false, taskUpdated);
  const missing = field === "tracker" ? "cardinality(r.trackers)=0" :
    field === "status" ? "cardinality(r.statuses)=0" :
    field === "business-status" ? "cardinality(r.business_status)=0" :
    column && field !== "_id" ? column + " is null" : undefined;
  if (!missing) return;
  if (complexListingFields.has(field)) {
    const exception = presentException("r", bind(field));
    return present ? `(not (${missing}) or ${exception})` : `(${missing} and not ${exception})`;
  }
  return present ? `not (${missing})` : missing;
}

function listingMatch(name: string, value: string, bind: (s: string) => string, alternatives: (s:string) => string[][], base?: string) {
  if (name === "field") {
    const choices = alternatives(value);
    const system = choices[0][0];
    const column = system === "https://stoke.exe.xyz/fhir/field/workgroup" ? "workgroup" :
      system === "https://stoke.exe.xyz/fhir/field/specification" ? "specification" : undefined;
    if (!column || !choices.every(([s,code]) => s===system && code)) return;
    const codes = choices.map(([,code]) => bind(code));
    const field = "r." + column;
    // Keep the scalar probe separate from array overlap. Under RLS the
    // latter cannot be pushed through the security barrier. Only repeated
    // or oversized values use the empty bucket and need the exact recheck.
    const values = codes.join(",");
    return {
      condition: `(${field} in (${values},'') and (${field}<>'' or ${field}s && array[${values}]::text[]))`,
      unordered: true,
    };
  }
  if (name === "tracker") {
    const refs = value.split(",").map(v => stripLocalBase(v, base) ?? v);
    if (refs.every(v => trackerRef.test(v))) return listingTrackers(refs, bind, base);
  }
  if ((name === "status" || name === "status:not") && /^[a-z-]+(,[a-z-]+)*$/.test(value)) {
    // Match the partial index even under a generic prepared plan.
    if (name === "status:not" && value === "completed,cancelled")
      return {condition: "not (r.statuses && array['completed','cancelled']::text[])", ordered: true};
    const test = `r.statuses && string_to_array(${bind(value)},',')`;
    return {condition: name === "status" ? test : `not (${test})`};
  }
}

const spaceRef = /^Group\/[a-zA-Z0-9.-]{1,64}$/;
const trackerRef = /^Basic\/[a-zA-Z0-9.-]{1,64}$/;
function listingTrackers(values: string[], bind: (s:string) => string, base?: string) {
  const unique = [...new Set(values)];
  if (unique.length === 1) {
    if (!base) {
      const ref = bind(unique[0]);
      const partitions = [`r.tracker=${ref}`, `(r.tracker is null and ${ref}=any(r.trackers))`];
      return {condition: `(${partitions.join(" or ")})`, partitions};
    }
    const rel = bind(unique[0]), abs = bind(base + unique[0]);
    const partitions = [
      `r.tracker=${rel}`,
      `r.tracker=${abs}`,
      `(r.tracker is null and r.trackers && array[${rel},${abs}]::text[])`,
    ];
    return {condition: `(r.tracker in (${rel},${abs}) or (r.tracker is null and r.trackers && array[${rel},${abs}]::text[]))`, partitions};
  }
  const expanded = [...new Set(base ? unique.flatMap(v => [v, base + v]) : unique)];
  // Keep SQL fixed-size regardless of list cardinality using newline (illegal in URLs).
  const refs = `string_to_array(${bind(expanded.join("\n"))},E'\\n')`;
  const partitions = [`r.tracker=any(${refs})`, `(r.tracker is null and r.trackers && ${refs})`];
  return {condition: `(${partitions.join(" or ")})`, partitions};
}

// _filter comparisons use folded equality. A negative comparison needs a
// distinct unequal value, while NOT must also accept a missing parameter.
// Never let SQL NULL escape a leaf into its enclosing Boolean expression.
export function listingComparison(
  path: string, op: string, value: string,
  bind: ((s: string) => string) & { taskSpaces?: boolean; taskUpdated?: boolean; base?: string; foldedStrings?: boolean }
) {
  const { taskSpaces, taskUpdated, base, foldedStrings } = bind;
  if (taskSpaces && path === "space" && op === "re") {
    const ref = stripLocalBase(value, base) ?? value;
    if (spaceRef.test(ref)) {
      const expanded = base ? [ref, base + ref] : [ref];
      return expanded.length === 1
        ? `${bind(expanded[0])}=any(r.spaces)`
        : `r.spaces && array[${expanded.map(bind)}]::text[]`;
    }
  }
  if (op === "pr" && /^(true|false)$/i.test(value))
    return listingPresence(path, value.toLowerCase() === "true", bind, taskUpdated);
  if (path === "tracker" && op === "re") {
    const ref = stripLocalBase(value, base) ?? value;
    if (trackerRef.test(ref)) {
      const { condition } = listingTrackers([ref], bind, base);
      return `(${condition}) is true`;
    }
  }
  if (path === "summary") {
    const literal = () => (foldedStrings ? `public.fold_string(${bind(value)})` : `lower(${bind(value)})`);
    if (op === "eq" || op === "ne")
      return `coalesce(r.summary${op === "eq" ? "=" : "<>"}${literal()},false)`;
    if (op === "co") return `coalesce(strpos(r.summary,${literal()})>0,false)`;
    if (op === "sw") return `coalesce(starts_with(r.summary,${literal()}),false)`;
    if (op === "ew") return `coalesce(starts_with(reverse(r.summary),reverse(${literal()})),false)`;
    // String gt/ge/lt/le compare the original trimmed starting character's
    // case-insensitive Unicode code point (R4 search_filter.html). Fall back to
    // term.value because r.summary already strips combining accents via fold_string.
  }
}

export function listingToken(path: string, unequal: boolean,
  matches: (value: string, system: string, digest?: string, nullableValue?: boolean) => string) {
  const compare = (value: string, system = "null::text", nullable = false) =>
    `${unequal ? "not " : ""}(${matches(value, system, undefined, nullable)})`;
  if (path === "status") {
    // Task.status is singular. Retain the full array semantics on imports
    // with multiple postings, keeping the common case free of subqueries.
    return `case cardinality(r.statuses) when 0 then false
      when 1 then ${compare("r.statuses[1]")}
      else exists(select from unnest(r.statuses) s(code) where ${compare("s.code")}) end`;
  }
  if (path === "business-status")
    return `case cardinality(r.business_status) when 0 then false
      when 1 then ${compare("(r.business_status[1]).value","(r.business_status[1]).system", true)}
      else exists(select from unnest(r.business_status) s where ${compare("s.value","s.system", true)}) end`;
}

const combiningMarks = /[\u0300-\u036f\u1ab0-\u1aff\u1dc0-\u1dff\u20d0-\u20ff\ufe20-\ufe2f]+/g;
export function hasTrigram(term: string) {
  return /[a-zA-Z0-9]{3}/.test(term.normalize("NFD").replace(combiningMarks, ""));
}

// A common substring can produce more index lookups than there are pages
// in the entire listing. Probe a bounded number of visible keys. The two
// paths are mutually exclusive and read the same snapshot under RLS.
export function summaryListing(groups: string[][], bind: (s: string) => string, foldedStrings = false) {
  // Each group supplies alternatives for one required condition. Drive the
  // lookup with one indexable group, then test the others on those rows.
  const ranked = groups.map(group => {
    const words = [...new Set(group)];
    return { words, indexed: words.every(hasTrigram), shortest: Math.min(...words.map(w => w.length)) };
  }).sort((a,b) => Number(b.indexed) - Number(a.indexed) ||
    a.words.length - b.words.length || b.shortest - a.shortest);
  const [first, ...remaining] = ranked.map(g => g.words.map(bind));
  const fold = (slot: string) => (foldedStrings ? `public.fold_string(${slot})` : `lower(${slot})`);
  const matches = (slots: string[]) =>
    "(" + slots.map(slot => `strpos(summary,${fold(slot)})>0`).join(" or ") + ")";
  const rest = remaining.map(slots => " and " + matches(slots)).join("");
  if (!ranked[0].indexed)
    return `(select * from task_listing where ${matches(first)}${rest})`;
  const threshold = 4096;
  // Bound the whole union as well as each individual probe. Overlap may
  // switch to a scan sooner but cannot duplicate or exclude a result.
  const from = first.length === 1 ? "" : `unnest(array[${first}]::text[]) words(word) cross join lateral `;
  const needle = first.length === 1 ? first[0] : "words.word";
  return `(with sample as materialized (
      select k collate "C" as key from ${from}public.title_keys('summary',${needle},${threshold+1},'{}'::text[]) as hits(k)
      limit ${threshold+1}
    )
    select * from task_listing where (select count(*) from sample) <= ${threshold}
      and key = any(array(select key from sample))${rest}
    union all
    select * from task_listing where (select count(*) from sample) > ${threshold}
      and ${matches(first)}${rest})`;
}

// Fast path for summary:contains queries that only project (key, version, modified):
// title_hits('summary', ...) already validates slot, not-deleted, RLS visibility,
// and every conjunctive word, so reusing (hit_key, version, modified) directly avoids
// re-probing task_listing_pkey once per matching Task.
export function summaryHits(words: string[], bind: (s: string) => string, foldedStrings = false) {
  const unique = [...new Set(words)].sort(
    (a, b) => Number(hasTrigram(b)) - Number(hasTrigram(a)) || b.length - a.length || (a < b ? -1 : a > b ? 1 : 0),
  );
  const [first, ...rest] = unique.map(bind);
  const fold = (slot: string) => (foldedStrings ? `public.fold_string(${slot})` : `lower(${slot})`);
  const matches = [first, ...rest].map((slot) => `strpos(summary,${fold(slot)})>0`).join(" and ");
  const threshold = 4096;
  const remaining = rest.length ? `array[${rest.join(",")}]::text[]` : `'{}'::text[]`;
  return `(with sample as materialized (
      select hit_key collate "C" as key, version, modified
      from public.title_hits('summary',${first},${threshold + 1},${remaining},'Task')
    )
    select key, version, modified from sample where (select count(*) from sample) <= ${threshold}
    union all
    select key, version, modified from task_listing
    where (select count(*) from sample) > ${threshold}
      and slot=(select active from index_state) and not deleted and ${matches})`;
}
