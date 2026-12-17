// Compare two native planners on the same authorized snapshot. No identifiers
// leave the runner. Use a populated, disposable journey database with text tags.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { SQL } from "bun";
import { plan } from "../src/engine/query";
import { scopedRead } from "../src/engine/store";

const url = new URL(process.env.STOKE_CAPACITY_CLONE!);
assert(url.hostname === "127.0.0.1" && /^\/journey_[a-f0-9]{32}$/.test(url.pathname));
assert(process.argv[2], "Pass the previous checkout");
const previous: typeof plan = (await import(resolve(process.argv[2], "src/engine/query.ts"))).plan;
const db = new SQL(url.href, { max: 1 });
const grant = { actor: "bench", epoch: "public", scopes: ["public"] };
const terms = [
  "minutes", "epic", "FHIR", "FHIR Infrastructure Minutes", "ballot reconciliation", "asynchronous",
  "the", "2026-11-23 InM WG Agenda Minutes", "SMART App Launch", "FHIR patient", "search parameter",
];
const phrases = [
  "meeting minutes", "US Core", "FHIR Infrastructure", "patient access", "ballot reconciliation",
  "not a single match", "Core US", "minutes meeting", "patient FHIR", "the minutes", "and the",
].map(s => JSON.stringify(s));
type Row = { key: string; version: number };
try {
  await scopedRead(db, grant, async (tx, _grant, _stamp, _version, indexes) => {
    assert(indexes.textReferences && indexes.datedText, "Install the multi-space text lookup first");
    await tx`set local statement_timeout = '15s'`;
    const spaces: { value: string }[] = await tx`
      select value,count(*)::int n from term where code='subject'
        and key>='Composition/' and key<'Composition0' and value ~ '^Group/[A-Za-z0-9.-]+$'
      group by value order by n desc,value collate "C" limit 11`;
    assert(spaces.length === 11, "Need multiple imported spaces");
    // --tasks exercises the same ordered windows on the issue workbench.
    // Include common single words as well as contextual and rare conjunctions.
    const tasks = process.argv.includes("--tasks");
    const taskScopes = [
      ["workgroup", "field", "https://stoke.exe.xyz/fhir/field/workgroup|fhir-infrastructure"],
      ["specification", "field", "https://stoke.exe.xyz/fhir/field/specification|fhir-us-core"],
      ["spaces", "space", "Group/cf-fmg,Group/cf-fhiri"],
      ["open", "status:not", "completed,cancelled"],
    ];
    const filters = tasks && process.argv.includes("--scoped") ? taskScopes : [["all"]];
    for (const kind of tasks ? ["Task"] : ["Composition", "Communication"]) {
      const pages = kind === "Composition";
      for (const scope of tasks ? ["summary:contains", "_text", "issue-discovery"] : pages ? ["all", "one", "multi"] : ["all"]) {
        const queries = tasks
          ? [...terms, "ballot", "resource", "Implementation Guide", "patient", "US Core", "subscription",
              "extension", "security privacy", "asynchronous request", "missingzzzz",
              ...(scope === "summary:contains" ? [] : phrases.slice(0, 5))]
          : scope === "all" ? [...terms, ...phrases] : [...terms.slice(0,5), ...phrases.slice(0,3)];
        for (const [filter, key, value] of filters) for (const text of filter === "all" ? queries :
          ["FHIR", "patient", "ballot", "search parameter", "asynchronous request", "the"]) {
          const params = new URLSearchParams(tasks ? "_sort=-modified,_id" : pages
            ? "type=wiki-page&status=amended,final&category:not=archived&_sort=-date,_id"
            : "_sort=-sent,_id&_include=Communication:part-of");
          params.set(tasks ? scope : pages ? "_text" : "_content", text);
          if (key) params.set(key, value);
          if (pages && scope !== "all") params.set("subject",
            (scope === "one" ? [0] : [0,5,10]).map(i => spaces[i].value).join(","));
          const expanded = process.argv.includes("--expanded");
          params.set("_total", "none");
          params.set("_count", expanded ? "21" : "11");
          params.set("_maxresults", params.get("_count")!);
          if (expanded) params.set("_offset", "20");
          const run = async (planner: typeof plan) => {
            const q = planner(kind, params, undefined, true, indexes);
            const start = performance.now();
            const first = q.leading ? await tx.unsafe<Row[]>(q.leading, q.values) : [];
            const rows = first.length === q.count ? first : await tx.unsafe<Row[]>(q.sql, q.values);
            const ms = Math.round((performance.now() - start) * 10) / 10;
            return { ms, first: first.length, rows: rows.map(r => [r.key, r.version]) };
          };
          const a = await run(previous), b = await run(plan), c = await run(plan), d = await run(previous);
          for (const sample of [b,c,d]) assert(JSON.stringify(sample.rows) === JSON.stringify(a.rows),
            `Changed ordered versions for ${kind} ${scope} ${text}`);
          console.log(JSON.stringify({
            kind, scope, filter, text, expanded, n: a.rows.length, previousFirst: a.first, first: b.first,
            before: [a.ms,d.ms], after: [b.ms,c.ms],
          }));
        }
      }
    }
  });
} finally {
  await db.close();
}
