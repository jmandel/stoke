// Compare visible Task keys and versions, before hydration, in one PG snapshot.
// The independent same-comment oracle intersects terms at Communication.key.
import assert from "node:assert/strict";
import { SQL } from "bun";
import { plan } from "../src/engine/query";
import { scopedRead } from "../src/engine/store";

const url = new URL(process.env.STOKE_CAPACITY_CLONE!);
assert(url.hostname === "127.0.0.1" && /^\/journey_[a-f0-9]{32}$/.test(url.pathname));
const db = new SQL(url.href, { max: 1 });
const grant = { actor: "bench", epoch: "public", scopes: ["public"] };
const path = "_has:Communication:part-of";
const cases = [
  ["quorum", "match"],
  ["epic", "match"],
  ["FHIR", "match"],
  ["ballot", "match"],
  ["the", "match"],
  ["ballot reconciliation", "match"],
  ["ballot reconciliation", "phrase"],
] as const;
type Row = { key: string; version: number; total?: number };
try {
  await scopedRead(db, grant, async (tx, _g, _s, _v, indexes) => {
    if (process.argv.includes("--issue-spaces")) {
      assert(indexes.taskSpaces, "Rebuild the Task listing first");
      await tx`set local statement_timeout = '15s'`;
      // A group of spaces can mix direct references with workgroup codes.
      // Compare the whole union before orderUnion, including overflow.
      for (const [label,space] of [
        ["large","Group/cf-lhs,Group/jira-other"], ["small","Group/cf-fmg,Group/cf-fhiri"],
      ]) {
        for (const word of ["SMART","FHIR","the","a","references","publication","minutes"]) {
          const branches = [
            new URLSearchParams({space}),
            new URLSearchParams({field:"https://stoke.exe.xyz/fhir/field/workgroup|implementable-technology-specifications"}),
          ];
          for (const params of branches) params.append("summary:contains", word);
          const run = async (taskSpaces: boolean) => {
            const q = plan("Task", new URLSearchParams(), branches, true, { ...indexes, taskSpaces });
            const at = performance.now();
            const rows = await tx.unsafe<Row[]>(q.sql + " limit 100001", q.values);
            return {ms: Math.round(performance.now() - at), rows};
          };
          const a = await run(false), b = await run(true), c = await run(true), d = await run(false);
          for (const sample of [b,c,d])
            assert(sample.rows.length === a.rows.length && sample.rows.every((r,i) =>
              r.key === a.rows[i].key && r.version === a.rows[i].version), "Space union disagreed");
          console.log(JSON.stringify({label,word,n:a.rows.length,term:[a.ms,d.ms],listing:[b.ms,c.ms]}));
        }
      }
      return;
    }
    assert(indexes.datedText, "Install the projected text lookup first");
    await tx`set local statement_timeout = '15s'`;
    if (process.argv.includes("--spaces")) {
      assert(indexes.textReferences, "Install the tagged text projection first");
      const spaces = await tx`
        select value,count(*)::int n from term where code='subject' and key >= 'Composition/' and key < 'Composition0'
          and value ~ '^Group/[A-Za-z0-9.-]+$'
        group by value order by n desc,value collate "C"`;
      assert(spaces.length > 2);
      for (const space of [spaces[0], spaces[Math.floor(spaces.length/2)], spaces.at(-1)]) {
        for (const text of ["minutes", "FHIR", "patient", "ballot reconciliation", '"US Core"']) {
          for (const total of ["none", "accurate"]) {
            const params = new URLSearchParams({
              subject: space.value, _text: text, _sort: "-date,_id", _count: "20", _total: total, _maxresults: "20",
            });
            const page = async (textReferences: boolean) => {
              const query = plan("Composition", params, undefined, true, { ...indexes, textReferences });
              const start = performance.now();
              const prefix = query.leading ? await tx.unsafe<Row[]>(query.leading, query.values) : [];
              const rows = prefix.length >= 20 ? prefix : await tx.unsafe<Row[]>(query.sql, query.values);
              return {
                ms: Math.round(performance.now() - start),
                rows: rows.map((r) => [r.key, r.version, r.total]),
              };
            };
            const before = await page(false), after = await page(true);
            const repeat = await page(true), control = await page(false);
            for (const result of [after, repeat, control]) assert.deepEqual(result.rows, before.rows);
            console.log(JSON.stringify({
              pages: space.n, text, total, separate: [before.ms, control.ms], tagged: [after.ms, repeat.ms],
            }));
          }
        }
      }
      return;
    }
    // Compare the complete ordered first page and its accurate total against
    // the general lookup. Disabling datedText also disables key probes.
    if (process.argv.includes("--threads")) {
      const links = process.argv.includes("--links");
      if (links) assert(indexes.communicationLinks, "Install communication links first");
      const authors: { value: string; n: number }[] = await tx`
        select value,count(*)::int as n from term where code='sender' and key like 'Communication/jira-%'
          and value ~ '^Practitioner/[A-Za-z0-9.-]+$'
        group by value order by count(*) desc,value collate "C"`;
      for (const author of [authors.find((a) => a.n === 2), authors.find((a) => a.n < 110), authors[0]]) {
        assert(author, "Need authors with different participation levels");
        for (const text of ["FHIR", "resource", "patient", "US Core", "ballot reconciliation", "zzzxabsenttt"]) {
          for (const independent of [false, true]) {
            const params = new URLSearchParams({
              _count: "50",
              _total: "accurate",
              _maxresults: "50",
              _sort: "-modified,_id",
            });
            if (independent) {
              params.set(path + ":sender", author.value);
              params.set(path + ":payload-text", text);
            } else {
              params.set(
                "_filter",
                path + "[sender re " + author.value + " and payload-text match " + JSON.stringify(text) + "]"
              );
            }
            const page = async (datedText: boolean, referenceEdges = false, textReferences = false, communicationLinks = false) => {
              const query = plan("Task", params, undefined, true, { ...indexes, datedText, referenceEdges, textReferences, communicationLinks });
              const start = performance.now();
              const rows = await tx.unsafe<Row[]>(query.sql, query.values);
              return {
                ms: Math.round(performance.now() - start),
                rows: rows.map((r) => [r.key, r.version, r.total]),
              };
            };
            const tags = links || process.argv.includes("--tags"), edges = process.argv.includes("--edges");
            if (tags || edges || links) {
              if (tags) assert(indexes.textReferences, "Install the tagged text projection first");
              if (edges) assert(indexes.referenceEdges, "Install the reference edge projection first");
              const before = await page(true, tags && edges, links);
              const after = await page(true, edges, tags, links);
              const repeat = await page(true, edges, tags, links);
              const control = await page(true, tags && edges, links);
              for (const result of [after, repeat, control]) assert.deepEqual(result.rows, before.rows);
              console.log(JSON.stringify({
                comments: author.n, text, independent, matches: Number(before.rows[0]?.[2] ?? 0),
                [links ? "baseline" : tags ? "separate" : "terms"]: [before.ms, control.ms],
                [links ? "links" : tags ? "tagged" : "edges"]: [after.ms, repeat.ms],
              }));
              continue;
            }
            const control = await page(false);
            const projected = await page(true);
            assert.deepEqual(projected.rows, control.rows);
            console.log(
              JSON.stringify({
                comments: author.n,
                text,
                independent,
                matches: Number(projected.rows[0]?.[2] ?? 0),
                generalMs: control.ms,
                projectedMs: projected.ms,
              })
            );
          }
        }
      }
      return;
    }
    async function execute(params: Record<string, string>, projected: boolean) {
      const q = plan("Task", new URLSearchParams({ ...params, _sort: "_id" }), undefined, false, {
        datedText: projected,
      });
      const start = performance.now();
      const rows = await tx.unsafe<Row[]>(q.sql, q.values);
      const ms = Math.round((performance.now() - start) * 10) / 10;
      return { ms, keys: rows.map((r) => [r.key, r.version]) };
    }
    for (const [text, op] of cases) {
      const ordinary = { [path + ":payload-text"]: op === "match" ? text : JSON.stringify(text) };
      const boolean = { _filter: path + "[payload-text " + op + " " + JSON.stringify(text) + "]" };
      const reference = await execute(ordinary, false);
      const times: number[] = [];
      for (const [params, projected] of [
        [ordinary, true],
        [boolean, false],
        [boolean, true],
        [ordinary, false],
      ] as const) {
        const result = await execute(params, projected);
        assert.deepEqual(result.keys, reference.keys);
        times.push(result.ms);
      }
      console.log(
        JSON.stringify({
          text,
          op,
          n: reference.keys.length,
          first: reference.ms,
          ordinaryProjected: times[0],
          filterGeneral: times[1],
          filterProjected: times[2],
          ordinaryGeneral: times[3],
        })
      );
    }

    const [author] = await tx`
      select value from term where code='sender' and key like 'Communication/%' and value like 'Practitioner/%'
      group by value order by count(*) desc,value collate "C" limit 1`;
    assert(author, "Expected multiple comments");
    for (const text of ["FHIR", "ballot"]) {
      const expected = await tx`
        with authored as materialized (
          select key from term where code='sender' and key like 'Communication/%'
            and folded_digest=md5(lower(${author.value}))::uuid and value=${author.value}
        ), matching as materialized (
          select c.key from authored c
          cross join lateral (select from term p where p.key=c.key and p.code='_content'
            and p.words @@ plainto_tsquery('simple',${text}) limit 1) x
        )
        select r.key,r.current_version as version from resource r where r.kind='Task' and not r.deleted
        and r.key in (
          select split_part(edge.value,'/_history/',1) collate "C" from matching c
          cross join lateral (select value from term where key=c.key and code='part-of' offset 0) edge
        ) order by r.key`;
      assert(expected.length, "Expected correlated hits on this imported corpus");
      const separate = await execute({ [path + ":sender"]: author.value, [path + ":payload-text"]: text }, true);
      const same = await execute(
        { _filter: path + "[sender re " + author.value + " and payload-text match " + text + "]" },
        true
      );
      assert.deepEqual(
        same.keys,
        expected.map((r: Row) => [r.key, r.version])
      );
      const other = new Set(separate.keys.map((k) => k[0]));
      assert(same.keys.every(([k]) => other.has(k)));
      console.log(
        JSON.stringify({
          text,
          same: same.keys.length,
          independent: other.size,
          sameMs: same.ms,
          independentMs: separate.ms,
        })
      );
    }
  });
} finally {
  await db.close();
}
