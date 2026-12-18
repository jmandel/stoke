import { searchFixture } from "./search-fixture";
import { beforeAll, describe, expect, test } from "bun:test";
import { plan, SearchError } from "../query";
import { seed } from "../store";
import type { Access } from "../store";

test("text comparisons reject unsupported fields and oversized words", () => {
  const long = "é".repeat(1024);
  for (const [kind, expression] of [
    ["Communication", "part-of._text match unknown"],
    ["Communication", "part-of:Wrong._text match unknown"],
    ["Task", "owner:Task._text match unknown"],
    ["Task", "_content match quorum"],
    ["Task", "status match requested"],
    ["Task", "issue-discovery phrase ballot"],
    ["Task", 'summary match "draft"'],
    ["Task", '_text phrase "  "'],
    ["Task", '_text match "ballot ' + long + '"'],
    ["Task", "_has:Communication:part-of[_content match " + long + "]"],
    ["Binary", "_text match quorum"],
  ])
    expect(() => plan(kind, new URLSearchParams({ _filter: expression }))).toThrow(SearchError);
  expect(() => plan("Communication", new URLSearchParams({ _content: "prefix " + long }))).toThrow(
    SearchError
  );
  const value = 'text"] or not (status eq secret) or [';
  const q = plan("Task", new URLSearchParams({ _filter: "_text match " + JSON.stringify(value) }));
  expect(q.values).toContain(value);
  expect(q.sql).not.toContain(value);
});

const dsn = process.env.ENGINE_TEST_DB;
describe.skipIf(!dsn)("ordinary text and Boolean text", () => {
  const fixture = searchFixture();
  const reader = { actor: "v", epoch: "1", scopes: ["public"] };
  const all = { ...reader, scopes: ["public", "staff"] };
  const restricted = { ...all, only: ["Communication/hidden"] };
  const task = (id: string, text = "") => ({
    resourceType: "Task",
    id,
    status: "requested",
    intent: "order",
    ...(text && {
      text: { status: "generated", div: '<div xmlns="http://www.w3.org/1999/xhtml">' + text + "</div>" },
    }),
  });
  const comment = (id: string, parent: string, author: string, ...words: string[]) => ({
    resourceType: "Communication",
    id,
    status: "completed",
    partOf: [{ reference: "Task/" + parent }],
    sender: { reference: "Practitioner/" + author },
    payload: words.map((contentString) => ({ contentString })),
  });
  const search = (kind: string, q: Record<string, string>, grant: Access = reader) =>
    fixture.engine.search(grant, kind + "?" + new URLSearchParams({ _sort: "_id", ...q }));
  const ids = async (kind: string, q: Record<string, string>, grant: Access = reader) =>
    (await search(kind, q, grant)).entry.map((e) => e.resource.id);
  const by = (where: string) => "_has:Communication:part-of[sender re Practitioner/p and " + where + "]";
  const match = by('payload-text match "review minutes"');
  const phrase = by('payload-text phrase "review minutes"');

  beforeAll(async () => {
    await seed(fixture.db, [
      ...[
        task("a"),
        task("b", "Ballot Review"),
        task("c"),
        task("d"),
        task("e"),
        comment("one", "a", "p", "Review minutes"),
        comment("two", "a", "p", "REVIEW minutes"),
        comment("other", "b", "q", "review minutes"),
        comment("same", "b", "p", "approved"),
        comment("order", "c", "p", "Minutes up for review"),
        comment("split", "d", "p", "review", "minutes"),
        comment("substring", "e", "p", "Preview minutes"),
      ].map((resource) => ({ scope: "public", resource })),
      { scope: "staff", resource: comment("hidden", "b", "p", "review minutes") },
      { scope: "staff", resource: comment("unlisted", "c", "p", "review minutes") },
      { scope: "staff", resource: task("private", "Ballot review") },
      { scope: "public", resource: comment("external", "private", "p", "review minutes") },
    ]);
  });

  test("payload-text limits comment navigation to one visible payload, independent of status and sender", async () => {
    expect(await ids("Communication", {"payload-text":"completed"})).toEqual([]);
    expect(await ids("Communication", {"payload-text":"review minutes"})).toEqual(["external","one","order","other","two"]);
    expect(await ids("Task", {"_has:Communication:part-of:payload-text":'"review minutes"'})).toEqual(["a","b"]);
    const exact = by('payload-text phrase "review minutes"');
    expect(await ids("Task", {_filter: exact})).toEqual(["a"]);
    expect(await ids("Task", {_filter: exact},restricted)).toEqual(["a","b"]);
    expect(await ids("Task", {_filter: by('payload-text co "review minutes"')})).toEqual(["a","e"]);
    expect(await ids("Task", {_filter: by('payload-text match "review minutes"')})).toEqual(["a","c"]);
    expect(() => plan("Task", new URLSearchParams({"payload-text":"quorum"}))).toThrow(SearchError);
  });

  test("correlation, token boundaries, positions, payloads and visible parents", async () => {
    expect(await ids("Task", { _filter: match })).toEqual(["a", "c"]);
    expect(await ids("Task", { _filter: phrase })).toEqual(["a"]);
    expect(await ids("Task", { _filter: by('payload-text co "review minutes"') })).toEqual(["a", "e"]);
    expect(await ids("Task", { _filter: phrase }, restricted)).toEqual(["a", "b"]);
    expect(await ids("Task", { _filter: phrase }, all)).toEqual(["a", "b", "c", "private"]);
    expect(await ids("Task", { _filter: "not (" + phrase + ")" }, restricted)).toEqual(["c", "d", "e"]);
    expect(await ids("Task", { _filter: match + ' or _text phrase "ballot review"' })).toEqual([
      "a",
      "b",
      "c",
    ]);
    expect(await ids("Communication", { _filter: 'part-of:Task._text match "review ballot"' })).toEqual([
      "other",
      "same",
    ]);
    expect(await ids("Communication", { _filter: 'part-of:Task._text phrase "review ballot"' })).toEqual([]);
    expect(
      await ids(
        "Communication",
        { _filter: "part-of:Task[status eq requested]._text match ballot" },
        restricted
      )
    ).toEqual(["hidden", "other", "same"]);
    expect(await ids("Communication", { "part-of:Task._text": "ballot" }, all)).toEqual([
      "external",
      "hidden",
      "other",
      "same",
    ]);
    expect(
      await ids("Task", {
        "_has:Communication:part-of:sender": "Practitioner/p",
        "_has:Communication:part-of:payload-text": "review minutes",
      })
    ).toEqual(["a", "b", "c"]);
  });

  test("mixed predicates intersect at the right resource across operand orders", async () => {
    const sender = "sender re Practitioner/p";
    const words = 'payload-text match "review minutes"';
    const status = "status eq completed";
    for (const parts of [
      [sender, status, words],
      [words, sender, status],
      [status, words, sender],
    ]) {
      const expression = "_has:Communication:part-of[" + parts.join(" and ") + "]";
      expect(await ids("Task", { _filter: expression })).toEqual(["a", "c"]);
      expect(
        await ids("Task", { _filter: expression + " and status eq requested and _text match review" })
      ).toEqual([]);
      expect(
        await ids("Task", { _filter: expression + " or status eq completed or _text match review" })
      ).toEqual(["a", "b", "c"]);
    }
    const separate =
      "_has:Communication:part-of[sender re Practitioner/p] and status eq requested and _has:Communication:part-of[" +
      words +
      "]";
    expect(await ids("Task", { _filter: separate })).toEqual(["a", "b", "c"]);
    expect(
      await ids("Task", {
        "_has:Communication:part-of:sender": "Practitioner/p",
        _filter: "_has:Communication:part-of[" + words + "]",
      })
    ).toEqual(["a", "b", "c"]);
    expect(
      await ids("Task", { "_has:Communication:part-of:sender": "Practitioner/p", _text: "ballot" })
    ).toEqual(["b"]);
  });

  test("a small author set and a large discussion both retain the full visible result", async () => {
    const grant = { ...reader, scopes: ["discussion"] };
    const staff = { ...reader, scopes: ["discussion", "restricted"] };
    const limited = {
      ...staff,
      only: [
        "Task/case",
        "Task/case2",
        "Communication/by-reader",
        "Communication/also-reader",
        "Communication/pin",
        "Communication/allowed",
      ],
    };
    const edge = "_has:Communication:part-of";
    const sender = { [edge + ":sender"]: "Practitioner/reader" };
    const results = (text: string, access: Access) =>
      ids("Task", { ...sender, [edge + ":payload-text"]: text }, access);
    await seed(fixture.db, [
      ...[
        task("case"),
        task("case2"),
        task("Case"),
        comment("by-reader", "case", "reader", "other"),
        comment("also-reader", "case2", "reader", "other"),
        comment("pin", "case/_history/1", "writer", "review notes"),
        comment("near", "Case", "writer", "review notes"),
        comment("near2", "case2", "writer", "notes for review"),
      ].map((resource) => ({ scope: "discussion", resource })),
      { scope: "restricted", resource: comment("allowed", "case2/_history/1", "writer", "review notes") },
      { scope: "restricted", resource: comment("denied", "case", "writer", "secret") },
    ]);
    const words = '"review notes"';
    async function verify() {
      expect(await results(words, grant)).toEqual(["case"]);
      expect(await results(words, limited)).toEqual(["case", "case2"]);
      expect(await results("secret", limited)).toEqual([]);
      expect(await results("secret", staff)).toEqual(["case"]);
      expect(await results("review notes", grant)).toEqual(["case", "case2"]);
      expect(
        await ids(
          "Task",
          {
            _filter: edge + "[payload-text phrase " + words + "] and " + edge + "[sender re Practitioner/reader]",
          },
          grant
        )
      ).toEqual(["case"]);
      expect(
        await ids(
          "Task",
          { _filter: edge + "[sender re Practitioner/reader and payload-text match review]" },
          grant
        )
      ).toEqual([]);
    }
    await verify();
    // Force edge overflow with just two candidate parents and one prolific
    // writer. The wide plan must still discover the pinned and private hits.
    await seed(
      fixture.db,
      Array.from({ length: 1030 }, (_, i) => ({
        scope: "discussion",
        resource: comment("extra-" + i, "case", "writer", "filler"),
      }))
    );
    await verify();
    // More visible text hits than candidate edges. Unrelated and hidden
    // comments must never create extra hits or inflate the page total.
    await seed(fixture.db, [
      {scope: "discussion", resource: comment("late", "case2/_history/1", "writer", "filler")},
      {scope: "restricted", resource: comment("private-hit", "case2", "writer", "hiddenword")},
      ...Array.from({length: 12}, (_, i) => ({
        scope: "discussion", resource: comment("unrelated-" + i, "Case", "writer", "filler", "hiddenword"),
      })),
    ]);
    expect(await results("filler", grant)).toEqual(["case", "case2"]);
    expect(await results("hiddenword", grant)).toEqual([]);
    expect(await results("hiddenword", staff)).toEqual(["case2"]);
    const page = await search("Task", { ...sender, [edge + ":payload-text"]: "filler", _count: "1", _total: "accurate" }, grant);
    expect(page.total).toBe(2);
    expect(page.entry.map(e => e.resource.id)).toEqual(["case"]);
    expect(
      await ids(
        "Task",
        { _filter: edge + "[sender re Practitioner/writer and payload-text match filler]" },
        grant
      )
    ).toEqual(["Case", "case", "case2"]);
    expect(
      await ids(
        "Task",
        { _filter: edge + "[sender re Practitioner/writer and payload-text match review]" },
        grant
      )
    ).toEqual(["Case", "case", "case2"]);
  });

  test("text and local references share one visible document, including pinned senders", async () => {
    const grant = {
      ...reader,
      scopes: ["tagged", "partial"],
      only: ["granted", "pinned", "lower", "oversized", "split-tag"].map(id => "Communication/" + id),
    };
    const note = (id: string, sender: string, ...words: string[]) => ({
      ...comment(id, "a", sender, ...words),
      subject: {reference: "Group/team/_history/2"},
    });
    await seed(fixture.db, [
      {scope: "tagged", resource: note("pinned", "P/_history/3", "tagged words", "tagged words")},
      {scope: "tagged", resource: note("lower", "p", "tagged words")},
      {scope: "tagged", resource: note("split-tag", "P", "tagged", "words")},
      {scope: "partial", resource: note("granted", "P", "tagged words")},
      {scope: "partial", resource: note("tag-denied", "P", "tagged words")},
      {scope: "tagged", resource: note("oversized", "P/_history/" + "a".repeat(3500), "tagged words")},
    ]);
    const hits = (q: Record<string, string>) => ids("Communication", q, grant);
    const words = { "payload-text": '"tagged words"' };
    const sender = "Practitioner/P";
    const normal = { ...words, sender, subject: "Group/team" };
    const expected = ["granted", "oversized", "pinned"];
    expect(await hits(normal)).toEqual(expected);
    expect(await hits({ ...words, "sender:Practitioner": "P" })).toEqual(expected);
    expect(await hits({ ...words, sender: sender + "/_history/3" })).toEqual(["pinned"]);
    expect(await hits({ ...normal, subject: "Group/other" })).toEqual([]);
    expect(await hits({ ...words, "sender:not": sender })).toEqual(["lower"]);
    expect(await hits({ ...words, sender: sender + ",Practitioner/p" })).toEqual(["granted", "lower", "oversized", "pinned"]);
    const expr = 'payload-text phrase "tagged words" and sender re Practitioner/P';
    expect(await hits({ _filter: expr + " and subject re Group/team" })).toEqual(expected);
    expect(await hits({ _filter: "(" + expr + ") or _id eq lower" })).toEqual(["granted", "lower", "oversized", "pinned"]);
    expect(await hits({ _filter: "not (" + expr + ")" })).toEqual(["lower", "split-tag"]);
    const previews: Record<string, string>[] = [normal, { _filter: expr }, { ...normal, status: "completed" }];
    for (const query of previews) {
      const next = await hits({
        ...query, _sort: "-sent,_id", _count: "2", _offset: "1", _maxresults: "2", _total: "none",
      });
      expect(next).toEqual(expected.slice(1));
    }
    const page = await search("Communication", { ...normal, _count: "1", _offset: "1", _total: "accurate" }, grant);
    expect(page.total).toBe(3);
    expect(page.entry.map((e) => e.resource.id)).toEqual(["oversized"]);
  });

  test("reference alternatives bind inside a single text match and preserve independent groups", async () => {
    const subject = "Group/red,Group/blue";
    const query = { "payload-text": "scopeword", subject };
    const entry = (id: string, parent: string, author: string, group: string) => ({
      ...comment(id, parent, author, "scopeword"),
      subject: { reference: "Group/" + group },
    });
    await seed(fixture.db, [
      {scope: "colors", resource: entry("one-red", "a", "p", "red/_history/7")},
      {scope: "colors", resource: entry("two-blue", "b", "q", "blue")},
      {scope: "colors", resource: entry("three-green", "c", "p", "green")},
      {scope: "colors", resource: entry("four-red", "d", "r", "red")},
      {scope: "elsewhere", resource: entry("hidden-red", "e", "q", "red")},
    ]);
    const actor = { ...reader, scopes: ["colors", "public"] };
    const hits = (q: Record<string, string>) => ids("Communication", q, actor);
    const two = ["one-red", "two-blue"];
    const both = "(subject re Group/red or subject re Group/blue)";
    const who = "(sender re Practitioner/p or sender re Practitioner/q)";
    expect(await hits(query)).toEqual(["four-red", ...two]);
    expect(await hits({ ...query, subject: "Group/red,Group/red" })).toEqual(["four-red", "one-red"]);
    expect(await hits({ ...query, subject: "Group/red/_history/7,Group/blue", sender: "Practitioner/p" })).toEqual(["one-red"]);
    expect(await hits({ ...query, sender: "Practitioner/p,Practitioner/q" })).toEqual(two);
    expect(await hits({ ...query, sender: "Practitioner/p" })).toEqual(["one-red"]);
    expect(await hits({ _filter: both + " and payload-text match scopeword and " + who })).toEqual(two);
    expect(await hits({ _filter: who + " and " + both + " and payload-text match scopeword" })).toEqual(two);
    expect(await hits({ _filter: "not " + both + " and payload-text match scopeword" })).toEqual(["three-green"]);
    const edge = "_has:Communication:part-of";
    expect(await ids("Task", { _filter: edge + "[" + both + " and sender re Practitioner/q and payload-text match scopeword]" }, actor)).toEqual(["b"]);
    const ordered = { ...query, _sort: "-sent,_id", _total: "none", _maxresults: "2", _count: "2" };
    expect(await hits(ordered)).toEqual(["four-red", "one-red"]);
    const params = new URLSearchParams(ordered);
    params.append("subject", "Group/green,Group/blue");
    const repeated = await fixture.engine.search(actor, "Communication?" + params);
    expect(repeated.entry.map((e) => e.resource.id)).toEqual(["two-blue"]);
  });

  test("ordered phrase probes recheck positions, stop at the work budget and fall back without losing later hits", async () => {
    const scope = "phrases";
    const grant = { ...reader, scopes: [scope] };
    const entry = (id: string, ...words: string[]) => ({
      scope, resource: { ...comment(id, "a", "p", ...words), sent: "2026-04-01T00:00:00Z" },
    });
    await seed(fixture.db, [
      entry("first", "red-blue comet", "red-blue comet"),
      ...Array.from({ length: 140 }, (_, i) => entry("middle-" + i, "comet red-blue")),
      entry("split-comet", "red-blue", "comet"),
      entry("zlast", "red-blue comet"),
    ]);
    const phrase = '"red-blue comet"';
    const cases: Record<string, string>[] = [
      { "payload-text": phrase },
      { _filter: "payload-text phrase " + phrase },
      { "payload-text": phrase, sender: "Practitioner/q,Practitioner/p" },
      { _filter: "sender re Practitioner/p and payload-text phrase " + phrase },
    ];
    for (const query of cases) {
      const base = { ...query, _sort: "-sent,_id", _total: "none" };
      const preview = (n: string, offset = "0") => ids("Communication", {
        ...base, _count: n, _maxresults: n, _offset: offset,
      }, grant);
      expect(await preview("1")).toEqual(["first"]);
      expect(await preview("2")).toEqual(["first", "zlast"]);
      expect(await preview("1", "1")).toEqual(["zlast"]);
      expect(await preview("1", "129")).toEqual([]);
      expect((await search("Communication", { ...base, _total: "accurate" }, grant)).total).toBe(2);
    }
  });

  test("the same text query agrees across grammars, grants, projections and scan mode", async () => {
    const check = async () => {
      for (const grant of [reader, restricted, all]) {
        for (const [op, value] of [
          ["match", "minutes review"],
          ["phrase", '"minutes review"'],
        ]) {
          const leaf = "_content " + op + ' "minutes review"';
          const expected = await ids("Communication", { _content: value }, grant);
          expect(await ids("Communication", { _filter: leaf }, grant)).toEqual(expected);
          const path = "_has:Communication:part-of:";
          const parents = await ids("Task", { [path + "_content"]: value }, grant);
          expect(await ids("Task", { _filter: path + leaf }, grant)).toEqual(parents);
        }
        expect(await ids("Task", { _filter: match }, grant)).toEqual(
          grant === reader ? ["a", "c"] : grant === restricted ? ["a", "b", "c"] : ["a", "b", "c", "private"]
        );
      }
      const q = { _filter: phrase, _facet: "status", _summary: "count" };
      const count = await search("Task", q, restricted);
      expect(count.total).toBe(2);
      expect(count.meta?.extension).toHaveLength(1);
      expect(count.meta?.extension).toEqual(
        (await search("Task", { ...q, _filter: "_id eq a or _id eq b" }, restricted)).meta?.extension
      );
      const page = await search("Task", { _filter: phrase, _revinclude: "Communication:part-of" });
      expect(page.entry.map((e) => e.resource.id).sort()).toEqual(["a", "one", "two"]);
    };
    const install = async (file: string) => {
      await fixture.db.unsafe(await Bun.file(import.meta.dir + "/" + file + ".sql").text()).simple();
      await fixture.db`update index_state set stamp=gen_random_uuid()`;
    };
    await check();
    try {
      await install("scan");
      await check();
    } finally {
      await install("indexed");
      await install("content");
      await install("text-hits");
    }
  });
});

describe.skipIf(!dsn)("R4-402 pasted titles and explicit Boolean text", () => {
  const fixture = searchFixture();
  const visible = { actor: "reader", epoch: "1", scopes: ["public"] };
  const both = { ...visible, scopes: ["public", "private"] };
  beforeAll(async () => {
    const rows = [
      ["a", "FHIR draft"],
      ["b", "CDA ballot"],
      ["c", "FHIR or CDA and NOT required (draft)"],
      ["d", "FHIR ballot"],
      ["hidden", "FHIR ballot"],
    ];
    await seed(fixture.db, rows.flatMap(([id, text]) => {
      const scope = id === "hidden" ? "private" : "public";
      return [
        { scope, resource: {
          resourceType: "Task", id, status: "requested", intent: "order",
          text: { status: "generated", div: `<div xmlns="http://www.w3.org/1999/xhtml">${text}</div>` },
        } },
        { scope, resource: {
          resourceType: "Communication", id, status: "completed", payload: [{contentString: text}],
        } },
      ];
    }));
  });

  for (const [type, field] of [["Task", "_text"], ["Communication", "_content"]]) {
    test(type + " interprets operators only in _filter", async () => {
      for (const method of ["GET", "POST"] as const) {
        const ids = (name: string, value: string, grant = visible) =>
          fixture.matchIds(grant, type, new URLSearchParams({ [name]: value, _sort: "_id" }).toString(), method);
        for (const title of ["FHIR OR CDA", "CDA AND", "NOT required", '"FHIR or CDA"'])
          expect(await ids(field, title)).toEqual(["c"]);
        expect(await ids(field, "FHIR (draft")).toEqual(["a", "c"]);
        expect(await ids(field, '"FHIR draft"')).toEqual(["a"]);

        const either = field + ' match "FHIR" or ' + field + ' match "CDA"';
        const ballot = field + ' match "ballot"';
        const query = "(" + either + ") and " + ballot;
        expect(await ids("_filter", query)).toEqual(["b", "d"]);
        expect(await ids("_filter", query, both)).toEqual(["b", "d", "hidden"]);
        expect(await ids("_filter", either + " and " + ballot)).toEqual(["b", "d"]);
        expect(await ids("_filter", field + ' match "FHIR" or (' + field + ' match "CDA" and ' + ballot + ")"))
          .toEqual(["a", "b", "c", "d"]);
        expect(await ids("_filter", query + " and not (" + field + ' phrase "FHIR ballot")')).toEqual(["b"]);
        for (const expr of ["(" + query, query + ")", query + " or", field + ' match ""']) {
          const res = await fixture.req(visible, method, type, "_filter=" + encodeURIComponent(expr));
          expect(res.status, expr).toBe(400);
          expect(res.body.resourceType).toBe("OperationOutcome");
        }
      }
    });
  }
});
