// Compare the general date join, existing Task listing and optional dated
// narrative index inside one authorized snapshot on a local import.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { SQL } from "bun";
import { plan } from "../../src/engine/query";
import { scopedRead } from "../../src/engine/store";

const url = new URL(process.env.STOKE_CAPACITY_CLONE!);
assert(url.hostname === "127.0.0.1" && /^\/journey_[a-f0-9]{32}$/.test(url.pathname));
assert(process.argv[2], "Pass the previous checkout");
const previous: typeof plan = (await import(resolve(process.argv[2], "src/engine/query.ts"))).plan;
const db = new SQL(url.href, { max: 1 });
const terms = [
  '"US Core"',
  '"Definition of"',
  '"resources should"',
  '"patient access"',
  '"in the"',
  '"the and"',
  '"Not sure"',
  '"FHIR patient example"',
  '"Code Systems and Valuesets should be anchored in THO"',
  '"workflow event"',
  '"ballot reconciliation"',
  '"FHIR Infrastructure"',
  '"Document Reference"',
  "US Core",
  "DocumentReference",
  "patient",
  "FHIR",
  "resource",
  "the",
  "FHIR patient example",
  "Subscription",
  "epic",
  "workflow event",
  "ballot reconciliation",
  "patient access",
  "absentzzzz",
];
const contextual = process.argv.includes("--context");
if (contextual)
  terms.push(
    "FHIR IG",
    "Implementation Guide",
    "FHIR patient",
    "subscription notification",
    "Document Reference",
    "SMART App Launch",
    "security privacy",
    "patient resource",
    "asynchronous request",
  );
type Hit = { key: string; version: number };
try {
  const reader = { actor: "bench", epoch: "public", scopes: ["public"] };
  await scopedRead(db, reader, async (tx, _viewer, _stamp, _visibility, indexes) => {
    if (!contextual)
      assert(indexes.taskText && indexes.datedText, "Install the optional Task text projection first");
    for (const [i, text] of terms.entries()) {
      const params = new URLSearchParams({
        [contextual ? "issue-discovery" : "_text"]: text,
        _sort: "-modified,_id",
        _elements: "identifier,description,lastModified,owner,requester,extension",
        "_stoke-excerpt": "true",
        _total: "none",
        _count: "21",
        _maxresults: "21",
        _offset: process.argv.includes("--expanded") ? "20" : "0",
      });
      const choices = [
        previous("Task", params, undefined, true, { ...indexes, taskText: false }),
        plan("Task", params, undefined, true, { ...indexes, taskText: false }),
        // Also verify the fallback even when the adaptive probe fills the window.
        contextual
          ? { ...plan("Task", params, undefined, true, { ...indexes, taskText: false }), leading: undefined }
          : plan("Task", params, undefined, true, indexes),
      ];
      if (contextual)
        assert(!choices[0].leading && choices[1].leading && choices[1].sql.includes("task_listing"));
      else
        assert(
          choices[0].sql.includes("left join term") &&
            choices[1].sql.includes("task_listing") &&
            choices[2].sql.includes("text_hits"),
        );
      const ms: number[][] = [[], [], []],
        prefix: number[] = [];
      let expected: string | undefined;
      const order = [i % 3, (i + 1) % 3, (i + 2) % 3];
      for (const n of [...order, ...order.slice().reverse()]) {
        const q = choices[n];
        const start = performance.now();
        const first = q.leading ? await tx.unsafe<Hit[]>(q.leading, q.values) : [];
        const rows = first.length === q.count ? first : await tx.unsafe<Hit[]>(q.sql, q.values);
        ms[n].push(Math.round(10 * (performance.now() - start)) / 10);
        prefix[n] = first.length;
        const keys = JSON.stringify(rows.map((r) => [r.key, r.version]));
        expected ??= keys;
        assert.equal(keys === expected, true, "Key order or version mismatch at case " + i);
      }
      console.log(
        JSON.stringify({
          i,
          text,
          offset: params.get("_offset"),
          prefix,
          baseline: ms[0],
          listing: ms[1],
          [contextual ? "complete" : "dated"]: ms[2],
        }),
      );
    }
  });
} finally {
  await db.close();
}
