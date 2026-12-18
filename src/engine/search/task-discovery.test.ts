import { searchFixture } from "./search-fixture";
import { beforeAll, describe, expect, test } from "bun:test";
import { EXT } from "../../model";
import { transaction } from "../commit";
import { plan, SearchError } from "../query";
import { scopedRead, seed, type Access } from "../store";

test("issue discovery cannot be used on other types or produce ambiguous excerpts", () => {
  expect(() => plan("Composition", new URLSearchParams("issue-discovery=example"))).toThrow(SearchError);
  expect(() =>
    plan(
      "Task",
      new URLSearchParams(
        "issue-discovery=test&_text=test&_stoke-excerpt=true&_elements=id&_count=1&_maxresults=1&_total=none",
      ),
    ),
  ).toThrow(SearchError);
});

test("an oversized word cannot silently broaden a contextual query", () => {
  const planWords = (words: string) => plan("Task", new URLSearchParams({ "issue-discovery": words }));
  expect(() => planWords("exchange asynchronous " + "é".repeat(1024))).toThrow(/2046 bytes/);
  expect(() => planWords("exchange asynchronous " + "é".repeat(1023))).not.toThrow();
});

const dsn = process.env.ENGINE_TEST_DB;
describe.skipIf(!dsn)("native issue discovery", () => {
  const fixture = searchFixture();
  const reader = { actor: "reader", epoch: "1", scopes: ["public"] };
  const both = { ...reader, scopes: ["public", "private"] };
  const field = (name: string, code: string) => ({
    url: EXT.issueField,
    extension: [
      { url: "index", valueCoding: { system: "https://stoke.exe.xyz/fhir/field/" + name, code } },
    ],
  });
  const task = (id: string, spec = "us-exchange-routing", text = "Scenario") => ({
    resourceType: "Task",
    id,
    intent: "order",
    status: "requested",
    lastModified: "2026-07-01T00:00:00Z",
    description: "Asynchronous.request steps",
    text: { status: "generated", div: '<div xmlns="http://www.w3.org/1999/xhtml">' + text + "</div>" },
    extension: [field("specification", spec), field("workgroup", "fhir-infrastructure")],
  });
  const search = async (q: string, grant: Access = reader) =>
    (await fixture.engine.search(grant, "Task?" + q)).entry.map((e) => e.resource.id);
  beforeAll(async () => {
    await seed(fixture.db, [
      { scope: "public", resource: task("a") },
      { scope: "public", resource: task("b", "us-exchange-routing", "exchange asynchronous") },
      { scope: "public", resource: task("c", "other", "exchange asynchronous") },
      { scope: "public", resource: { ...task("acc", "santé"), description: "Café review" } },
      { scope: "private", resource: task("hidden") },
      { scope: "private", resource: task("permitted") },
    ]);
  });

  test("union, ordinary narrative, phrases, field boundaries, offsets and filters", async () => {
    for (const query of ["cafe+sante", "café+santé", "cafe%CC%81+santé"])
      expect(await search("issue-discovery=" + query)).toEqual(["acc"]);
    const q = "issue-discovery=exchange+asynchronous";
    expect(await search("_text=exchange+asynchronous")).toEqual(["b", "c"]);
    expect(await search(q)).toEqual(["a", "b", "c"]);
    expect(await search("issue-discovery=%22exchange+asynchronous%22")).toEqual(["b", "c"]);
    expect(await search("issue-discovery=request+infrastructure")).toEqual(["a", "b", "c"]);
    expect(await search("issue-discovery=exchange+infrastructure")).toEqual([]);
    expect(await search(q + "&_text=scenario")).toEqual(["a"]);
    expect(await search(q + "&status=completed")).toEqual([]);
    expect(
      await search(
        q +
          "&_sort=-modified,_id&_count=1&_maxresults=1&_total=none&_offset=1&_elements=description&_stoke-excerpt=true",
      ),
    ).toEqual(["b"]);
    expect(
      await search(q + "&_sort=-modified,_id&_count=1&_maxresults=1&_total=none&_offset=2"),
    ).toEqual(["c"]);
  });

  test("both the posting lookup and all result shapes honor key grants", async () => {
    for (const [grant, extra] of [
      [reader, []],
      [{ ...both, only: ["Task/permitted"] }, ["permitted"]],
      [both, ["hidden", "permitted"]],
    ] satisfies [Access, string[]][]) {
      const q = "issue-discovery=exchange+asynchronous";
      expect(await search(q, grant)).toEqual(["a", "b", "c", ...extra]);
      const result = await fixture.engine.search(grant, "Task?" + q + "&_summary=count");
      expect(result.total).toBe(3 + extra.length);
      const keys = await scopedRead(
        fixture.db,
        grant,
        (tx) => tx`select k from issue_context_keys('exchange asynchronous') as x(k) order by k`,
      );
      expect(keys.map((x: { k: string }) => x.k)).toEqual(["a", "b", ...extra].map((k) => "Task/" + k));
    }
  });

  test("ordered discovery windows include contextual hits before paging and enforce delegated visibility", async () => {
    const limited = { ...both, only:["Task/permitted"] };
    const window = "issue-discovery=exchange+asynchronous&_sort=-modified,_id&_total=none&_count=2&_maxresults=2";
    for (const [offset, expected] of [[0,["a","b"]], [2,["c","permitted"]]] as const) {
      const params = new URLSearchParams(window + "&_offset=" + offset);
      await scopedRead(fixture.db,limited,async(tx,_,_stamp,_v,indexes) => {
        const q = plan("Task",params,undefined,false,indexes);
        expect(q.leading).toBeDefined();
        for (const sql of [q.leading!,q.sql]) {
          const rows = await tx.unsafe(sql,q.values);
          expect(rows.map((r: {key: string}) => r.key)).toEqual(expected.map(id => "Task/" + id));
        }
      });
    }
    expect(await search(window + "&_offset=2",reader)).toEqual(["c"]);
    expect(await search(window + "&_text=scenario",limited)).toEqual(["a","permitted"]);
    expect(await search(window + "&status=completed",limited)).toEqual([]);
  });

  test("dated narratives preserve context-only hits and do not double count matches in both fields", async () => {
    const path = "issue-discovery=exchange+asynchronous&_sort=-modified,_id&_total=none&_count=8&_maxresults=8";
    const limited = { ...both, only: ["Task/permitted"] };
    const expected = ["a","b","c","permitted"];
    expect(await search(path, limited)).toEqual(expected);
    const sql = await Bun.file(import.meta.dir + "/task-text.sql").text();
    await fixture.db.begin(async tx => { await tx.unsafe(sql).simple(); });
    await fixture.db`update index_state set stamp=gen_random_uuid()`;
    expect(await search(path, limited)).toEqual(expected);
    expect(await search(path.replace("exchange+asynchronous","%22exchange+asynchronous%22"), limited)).toEqual(["b","c"]);
  });

  test("Task text tags preserve same-resource filters, context, ties and delegated access", async () => {
    // Reinstall on a populated projection to exercise the upgrade as well as backfill.
    const sql = await Bun.file(import.meta.dir + "/task-text.sql").text();
    await fixture.db.begin(async tx => { await tx.unsafe(sql).simple(); });
    await fixture.db`update index_state set stamp=gen_random_uuid()`;
    const grant = { ...both, only: ["Task/permitted"] };
    const base = "https://stoke.exe.xyz/fhir/field/";
    const spec = base + "specification|us-exchange-routing";
    const wg = base + "workgroup|fhir-infrastructure";
    const other = base + "specification|other";
    for (const [filter, expected] of [
      [`field=${spec}`, ["a", "b", "permitted"]],
      [`field=${spec},${other}&field=${wg}`, ["a", "b", "c", "permitted"]],
      [`field=${other}&field=${spec}`, []],
      [`field=${wg}&field:not=${spec}`, ["c"]],
      [`field=${spec},${base}specification|${"é".repeat(130)}`, ["a", "b", "permitted"]],
    ] as const) {
      const q = "issue-discovery=exchange+asynchronous&" + filter;
      expect(await search(q + "&_sort=_id", grant)).toEqual([...expected]);
      expect(await search(q + "&_sort=-modified,_id&_total=none&_count=2&_maxresults=2&_offset=1", grant))
        .toEqual(expected.slice(1, 3));
      expect((await fixture.engine.search(grant, "Task?" + q + "&_summary=count")).total).toBe(expected.length);
    }
    const q = new URLSearchParams(`field=${spec}&_text=%22exchange+asynchronous%22&summary:contains=request`);
    await scopedRead(fixture.db, grant, async (tx, _a, _s, _v, indexes) => {
      expect(indexes.taskTextTags).toBe(true);
      for (const taskTextTags of [false, true]) {
        const query = plan("Task", q, undefined, true, { ...indexes, taskTextTags });
        expect(query.values.includes(spec)).toBe(taskTextTags);
        const rows = await tx.unsafe(query.sql, query.values);
        expect(rows.map((row: {key: string}) => row.key)).toEqual(["Task/b"]);
      }
    });
  });

  test("a new request rechecks the grant and a continuation rejects a changed grant", async () => {
    const path = "Task?issue-discovery=exchange+asynchronous&_sort=_id&_count=3";
    const first = await fixture.engine.search(both, path);
    const cursor = first.link.find((link) => link.relation === "next")!.url;
    await expect(fixture.engine.search(reader, cursor)).rejects.toThrow(/expired/);
    expect(await search(path.slice(5) + "&_offset=3", reader)).toEqual([]);
    expect(await search(path.slice(5) + "&_offset=3", both)).toEqual(["hidden", "permitted"]);
  });

  test("union and mixed scope branches both intersect contextual matches with the remaining filters", async () => {
    const params = new URLSearchParams();
    for (const id of ["a", "c", "hidden"])
      params.append("branch", "Task?issue-discovery=exchange+asynchronous&_id=" + id);
    params.set("_sort", "_id");
    const result = await fixture.engine.search(reader, "Task/$or?" + params);
    expect(result.entry.map((e) => e.resource.id)).toEqual(["a", "c"]);
    expect(await search("issue-discovery=exchange+asynchronous&summary:contains=later")).toEqual([]);
  });

  test("shared union predicates retain punctuation, residual alternatives, overlap and delegated access", async () => {
    const common = "summary:contains=.&summary:contains=request&summary:contains=steps,stage";
    const union = (...parts: string[]) => {
      const p = new URLSearchParams();
      for (const part of parts) p.append("branch", "Task?" + part);
      return "Task/$or?" + p;
    };
    const path = union(common + "&summary:contains=async&_id=a,c,hidden,permitted",
      "_id=b,c&summary:contains=wrong&" + common, "_id=c&" + common);
    for (const [grant, expected] of [
      [reader, ["a", "c"]],
      [{ ...both, only: ["Task/permitted"] }, ["a", "c", "permitted"]],
    ] satisfies [Access, string[]][]) {
      for (const suffix of ["&_sort=_id", "&_sort=-modified", "&_sort=_id&_summary=false"]) {
        const result = await fixture.engine.search(grant, path + suffix);
        expect(result.entry.map(e => e.resource.id).sort()).toEqual(expected);
      }
      expect((await fixture.engine.search(grant, path + "&_summary=count")).total).toBe(expected.length);
    }
    const titleOnly = union(common, common + "&status=completed");
    expect((await fixture.engine.search(reader, titleOnly)).total).toBe(3);
    expect((await fixture.engine.search(reader, titleOnly.replaceAll("contains%3D.", "contains%3D-"))).total).toBe(0);
    await expect(fixture.engine.search(reader, union(common, common + "&_sort=_id"))).rejects.toThrow();
    await expect(fixture.engine.search(reader, union(common, common + "&summary:contains="))).rejects.toThrow();
  });

  test("a committed change to a field replaces the previous posting", async () => {
    await transaction(
      fixture.db,
      { scope: "public", actor: "writer" },
      {
        resourceType: "Bundle",
        type: "transaction",
        entry: [{ resource: task("edit", "one"), request: { method: "PUT", url: "Task/edit" } }],
      },
    );
    expect(await search("issue-discovery=asynchronous+one")).toEqual(["edit"]);
    const filter = "_text=scenario&field=https://stoke.exe.xyz/fhir/field/specification|";
    expect(await search(filter + "one")).toEqual(["edit"]);
    await transaction(
      fixture.db,
      { scope: "public", actor: "writer" },
      {
        resourceType: "Bundle",
        type: "transaction",
        entry: [{ resource: task("edit", "two"), request: { method: "PUT", url: "Task/edit" } }],
      },
    );
    expect(await search("issue-discovery=asynchronous+one")).toEqual([]);
    expect(await search("issue-discovery=asynchronous+two")).toEqual(["edit"]);
    expect(await search(filter + "one")).toEqual([]);
    expect(await search(filter + "two")).toEqual(["edit"]);
  });

  test("compact excerpts use only the authorized matching resource before subsetting", async () => {
    await seed(fixture.db, ["public", "private"].map(scope => {
      const text = "Routing the " + scope + " receipt into the inbox.";
      return { scope, resource: {
        ...task("receipt-" + scope, "other", text),
        note: [{ text }],
      }};
    }));
    for (const param of ["issue-discovery", "_text"]) {
      const result = await fixture.engine.search(reader,
        "Task?" + param + "=routing+receipt&_sort=-modified,_id&_count=1&_maxresults=1&_total=none&_elements=description&_stoke-excerpt=true");
      expect(result.entry.map(e => e.resource.id)).toEqual(["receipt-public"]);
      expect(result.entry[0].resource.note).toBeUndefined();
      expect(result.entry[0].resource.text).toBeUndefined();
      expect(JSON.stringify(result)).toContain("Routing the public receipt into the inbox.");
      expect(JSON.stringify(result)).not.toContain("private");
    }
  });

  test("a widened discovery window preserves title context, narrative hits, filters and access", async () => {
    await seed(fixture.db, Array.from({length:140},(_,i) => ({
      scope: i === 33 ? "private" : "public",
      resource: {
        ...task("density-" + String(i).padStart(3,"0"), i % 4 === 1 ? "adaptive" : "other",
          i % 4 === 3 ? "adaptive asynchronous" : "unrelated"),
        status: i === 35 ? "completed" : "requested",
        lastModified: "2026-10-01T00:00:00Z",
      },
    })));
    const params = new URLSearchParams({
      "issue-discovery":"adaptive asynchronous",status:"requested",_sort:"-modified,_id",
      _offset:"20",_count:"21",_maxresults:"21",_total:"none",
    });
    await scopedRead(fixture.db,reader,async(tx,_,_stamp,_v,indexes) => {
      const q = plan("Task",params,undefined,true,indexes);
      const keys = async (sql:string) =>
        (await tx.unsafe(sql,q.values)).map((r:{key:string})=>r.key);
      const hits = await keys(q.leading!);
      expect(hits).toHaveLength(21);
      expect(hits[0]).toBe("Task/density-045");
      expect(hits).toEqual(await keys(q.sql));
    });
  });
});
