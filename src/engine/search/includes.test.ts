import { SQL } from "bun";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { TraversalBudget } from "./traversal";
import { transaction } from "../commit";
import { plan, SearchError } from "../query";
import { Engine, initialize, seed, type Access } from "../store";
import { validateResource } from "../wire";

test("traversal cost accumulates across filters, paths, branches and includes", () => {
  const compile = (params: string) => plan("Task", new URLSearchParams(params));
  for (const q of [
    "_revinclude=Task:owner",
    "_revinclude=Task:status",
    "_revinclude=Communication:part-of:Composition",
    "_include=Task:owner:Task",
    "_include=Task:owner:",
    "_include:iterate=Task:owner:Practitioner:extra",
    "_include=Communication:sender",
    "_revinclude:iterate=WrongType:part-of",
    "_include=*:*",
    "_include=Task:*:Practitioner",
    "_include=*:owner",
    "_include=Communication:*",
    "_include:iterate=WrongType:*",
    "_revinclude=Practitioner:*",
    "_revinclude=Task:*:Task",
  ])
    expect(() => compile(q)).toThrow(SearchError);
  const fields = compile("_include=*").includes;
  expect(fields.length).toBeGreaterThan(1);
  expect(compile("_include=Task:*&_include=Task:owner").includes).toEqual(fields);
  expect(() => compile("_include=*".concat("&_include=*".repeat(Math.floor(64 / fields.length))))).toThrow(/budget/);
  const chain = "part-of.".repeat(10) + "status";
  compile(chain + "=requested");
  compile("_filter=" + chain + " eq requested");
  const expensive =
    chain +
    "=requested&_filter=" +
    "part-of.".repeat(4) +
    "status eq requested";
  expect(() => compile(expensive)).toThrow(/budget/);
  expect(() =>
    compile(chain + "=requested" + "&_include=Task:owner".repeat(10)),
  ).toThrow(/budget/);
  const branch = new URLSearchParams(chain + "=requested");
  expect(() => plan("Task", new URLSearchParams(), [branch, branch])).toThrow(
    /budget/,
  );
});

test("graph probes charge both reverse forms even without a matching edge", () => {
  const budget = new TraversalBudget();
  budget.probe(80000, true);
  budget.probe(40000, false);
  expect(() => budget.probe(1, true)).toThrow(/lookup budget/);
});

const dsn = process.env.ENGINE_TEST_DB;
describe.skipIf(!dsn)("versioned include graph", () => {
  let db: SQL, engine: Engine;
  const publicOnly = { actor: "reader", epoch: "1", scopes: ["public"] };
  const all = { ...publicOnly, scopes: ["public", "private"] };
  const ids = (b: Awaited<ReturnType<Engine["search"]>>) =>
    b.entry.map((e) => e.search.mode + " " + e.resource.id);
  const task = (id: string, parent?: string, owner = "p") => ({
    resourceType: "Task",
    id,
    intent: "order",
    status: "requested",
    owner: { reference: "Practitioner/" + owner },
    ...(parent && { partOf: [{ reference: "Task/" + parent }] }),
  });
  const comment = (id: string, parent: string) => ({
    resourceType: "Communication",
    id,
    status: "completed",
    sender: { reference: "Practitioner/q" },
    partOf: [{ reference: "Task/" + parent }],
  });
  beforeAll(async () => {
    const url = new URL(dsn!);
    const admin = new SQL(dsn!);
    const name = "includes_" + crypto.randomUUID().replaceAll("-", "");
    try {
      await admin.unsafe("create database " + name);
    } finally {
      await admin.close();
    }
    url.pathname = "/" + name;
    db = new SQL(url.href);
    await initialize(db);
    engine = new Engine(db, "http://localhost/fhir");
    await seed(db, [
      ...[
        task("a", "b"),
        task("b", "a", "q"),
        task("c", "b"),
        task("z", "hidden"),
        task("first"),
        task("last"),
        task("historic", "last/_history/1"),
        comment("before", "last/_history/1"),
        comment("one", "a"),
        comment("two", "a"),
        { resourceType: "Practitioner", id: "p" },
        ...Array.from({ length: 12 }, (_, i) =>
          task("long" + i, i ? "long" + (i - 1) : undefined),
        ),
      ].map((resource) => ({ scope: "public", resource })),
      { scope: "private", resource: task("hidden", "a") },
      { scope: "private", resource: comment("private", "b") },
      { scope: "private", resource: { resourceType: "Practitioner", id: "q" } },
    ]);
  });
  afterAll(async () => {
    await db?.close();
  });

  test("qualified projections follow pinned edges before stripping fields, including on continuation", async () => {
    const path = "Communication?_id=one,two&_include=Communication:part-of&_sort=_id&_count=1";
    for (const reader of [engine, new Engine(db, "http://localhost/fhir", undefined, "extract")]) {
      const first = await reader.search(publicOnly, path + "&_elements=Communication.sender,Task.owner");
      const next = await reader.search(publicOnly, first.link.find(l => l.relation === "next")!.url);
      for (const [page,id] of [[first,"one"],[next,"two"]] as const) {
        expect(ids(page)).toEqual(["match " + id, "include a"]);
        const [message, parent] = page.entry.map(e => e.resource);
        expect(message.partOf).toBeUndefined();
        expect(message.sender.reference).toBe("Practitioner/q");
        expect(parent.owner.reference).toBe("Practitioner/p");
        expect(parent.partOf).toBeUndefined();
        expect(parent.intent).toBe("order");
        for (const r of [message,parent]) expect(r.meta.tag.some((t:any) => t.code === "SUBSETTED")).toBeTrue();
      }
    }
    const full = await engine.search(publicOnly, path + "&_elements=sender");
    expect(full.entry[1].resource.partOf).toBeDefined();
    expect(full.entry[1].resource.meta.tag).toBeUndefined();
  });

  test("qualified projection follows reverse and iterative rules under the requested grant", async () => {
    const path = "Task?_id=b&_revinclude=Communication:part-of&_include:iterate=Communication:sender" +
      "&_elements=partOf,Task.status";
    expect(ids(await engine.search(publicOnly, path))).toEqual(["match b"]);
    const page = await engine.search(all, path);
    expect(ids(page)).toEqual(["match b", "include private", "include q"]);
    const [parent, message, author] = page.entry.map(e => e.resource);
    expect(parent.owner).toBeUndefined();
    expect(parent.partOf[0].reference).toBe("Task/a");
    expect(message.sender).toBeUndefined();
    expect(message.partOf[0].reference).toBe("Task/b");
    expect(author.meta.tag[0].code).toBe("SUBSETTED");
  });

  test("reverse includes and typed forward expansion check both endpoints under delegated grants", async () => {
    const path =
      "Task?_id=b&_revinclude=Communication:part-of:Task&_include:iterate=Communication:sender:Practitioner";
    for (const [grant, expectIds] of [
      [publicOnly, ["match b"]],
      [{ ...all, only: ["Practitioner/q"] }, ["match b"]],
      [
        { ...all, only: ["Communication/private"] },
        ["match b", "include private"],
      ],
      [all, ["match b", "include private", "include q"]],
    ] satisfies [Access, string[]][]) {
      const result = await engine.search(grant, path);
      expect(result.total).toBe(1);
      expect(ids(result)).toEqual(expectIds);
    }
    expect(
      ids(
        await engine.search(all, "Task?_id=b&_include=Task:owner:Organization"),
      ),
    ).toEqual(["match b"]);
    expect(
      ids(
        await engine.search(all, "Task?_id=b&_include=Task:owner:Practitioner"),
      ),
    ).toEqual(["match b", "include q"]);
    expect(
      ids(
        await engine.search(
          publicOnly,
          "Task?_id=z&_include:iterate=Task:part-of",
        ),
      ),
    ).toEqual(["match z"]);
    expect(ids(await engine.search(all, path + "&_summary=count"))).toEqual([]);
  });

  test("wildcards expand indexed fields under the same grant, including reverse and iterative rules", async () => {
    for (const access of [publicOnly, all, { ...all, only: ["Task/hidden"] }]) {
      const root = "Task?_id=a&_elements=id";
      const results = async (q: string) => ids(await engine.search(access, root + q)).sort();
      const expected = await results("&_include=Task:owner&_include=Task:part-of");
      expect(await results("&_include=*")).toEqual(expected);
      expect(await results("&_include=Task:*&_include=Task:owner")).toEqual(expected);
      expect(await results("&_revinclude=*")).toEqual(
        await results("&_revinclude=Task:part-of&_revinclude=Communication:part-of"));
      expect(await results("&_revinclude=Communication:*")).toEqual(["include one", "include two", "match a"]);
      expect(await results("&_revinclude=Communication:*&_include:iterate=Communication:*")).toEqual(
        await results("&_revinclude=Communication:part-of&_include:iterate=Communication:sender"));
      expect(await results("&_include:iterate=*")).toEqual(
        await results("&_include:iterate=Task:part-of&_include:iterate=Task:owner"));
    }
    await expect(engine.search(all, "Task?_id=long5&_include:iterate=Task:*")).rejects.toThrow(/budget/);
  });

  test("typed forward rules constrain each field on indexed and extracted pages", async () => {
    const resource = { ...task("paired"), requester: { reference: "Practitioner/q" } };
    await seed(db, [{scope:"public",resource}]);
    const root = "Task?_id=paired&_elements=id&_include=Task:owner:Organization&_include=Task:requester:Practitioner";
    for (const mode of ["indexed", "extract"] as const) {
      const reader = new Engine(db, engine.base, undefined, mode);
      expect(ids(await reader.search(publicOnly, root))).toEqual(["match paired"]);
      expect(ids(await reader.search(all, root))).toEqual(["match paired", "include q"]);
      expect(ids(await reader.search(all, root + "&_include=Task:owner:Practitioner")).sort())
        .toEqual(["include p", "include q", "match paired"]);
      expect(ids(await reader.search(publicOnly, "Task?_id=paired&_include=*"))).toEqual(["match paired", "include p"]);
    }
  });

  test("a paged include only expands direct rules for the current page's matches", async () => {
    const path =
      "Task?_id=a,b&_sort=_id&_count=1&_include:iterate=Task:part-of&_include=Task:owner&_elements=id";
    const first = await engine.search(all, path);
    expect(first.total).toBe(2);
    expect(ids(first)).toEqual(["match a", "include p", "include b"]);
    expect(first.entry[0].resource.owner).toBeUndefined();
    expect(first.entry[2].resource.owner.reference).toBe("Practitioner/q");
    const next = first.link.find((l) => l.relation === "next")!.url;
    expect(ids(await engine.search(all, next))).toEqual([
      "match b",
      "include q",
      "include a",
    ]);
    await expect(engine.search(publicOnly, next)).rejects.toThrow(/expired/);
    expect(
      ids(
        await engine.search(
          all,
          path + "&_offset=1&_total=accurate&_maxresults=1",
        ),
      ),
    ).toEqual(["match b", "include q", "include a"]);
  });

  test("cycles and overlapping references terminate without duplicating matches or includes", async () => {
    const query =
      "Task?_id=a&_include:iterate=Task:part-of&_revinclude:iterate=Task:part-of&_revinclude:iterate=Communication:part-of&_include:iterate=Communication:sender";
    const result = await engine.search(publicOnly, query);
    expect(ids(result).sort()).toEqual([
      "include b",
      "include c",
      "include one",
      "include two",
      "match a",
    ]);
    const expanded = await engine.search(all, query);
    expect(ids(expanded).sort()).toEqual([
      "include b",
      "include c",
      "include hidden",
      "include one",
      "include private",
      "include q",
      "include two",
      "include z",
      "match a",
    ]);
    expect(result.total).toBe(1);
    expect(expanded.total).toBe(1);
  });

  test("deeper paths work within budget and excess iteration fails without partial answers", async () => {
    for (const param of [
      "part-of.".repeat(5) + "_id=long0",
      "_filter=" + "part-of.".repeat(5) + "_id eq long0",
    ]) {
      expect(ids(await engine.search(publicOnly, "Task?" + param))).toEqual([
        "match long5",
      ]);
    }
    const path = "Task?_include:iterate=Task:part-of&_id=long";
    expect((await engine.search(publicOnly, path + "5")).entry).toHaveLength(6);
    const response = await engine.handle(
      new Request(engine.base + "/" + path + "11"),
      publicOnly,
    );
    expect(response.status).toBe(422);
    expect((await response.json()).resourceType).toBe("OperationOutcome");
  });

  test.skipIf(!process.env.ENGINE_GRAPH_SCALE)(
    "one extra visible edge fails the entire graph even on a one-match page",
    async () => {
      const visible = { ...publicOnly, scopes: ["fan"] };
      const expanded = { ...all, scopes: ["fan", "extra"] };
      const parents = Array.from({ length: 250 }, (_, i) => ({
        ...task("parent-" + i), status: "completed",
      }));
      const partOf = parents.map(p => ({ reference: "Task/" + p.id }));
      const children = Array.from({ length: 400 }, (_, i) => ({ ...task("child-" + i), partOf }));
      await seed(db, [
        ...[...parents, ...children].map(resource => ({ scope: "fan", resource })),
        { scope: "extra", resource: task("extra-child", parents[0].id) },
      ]);
      for (const [filter, matches, includes] of [
        ["status=completed&_revinclude=Task:part-of", 250, children],
        ["status=requested&_include:iterate=Task:part-of", 400, parents],
      ] as const) {
        const path = "Task?_sort=_id&_elements=id&_count=1&" + filter;
        const start = performance.now();
        const first = await engine.search(visible, path);
        const firstMs = performance.now() - start;
        const second = await engine.search(visible, first.link[1].url);
        const nextMs = performance.now() - start - firstMs;
        console.log({ filter, firstMs, nextMs });
        expect(ids(second)[0]).not.toEqual(ids(first)[0]);
        for (const page of [first, second]) {
          expect(page.total).toBe(matches);
          expect(ids(page).slice(1).sort()).toEqual(includes.map(r => "include " + r.id).sort());
        }
        const rejected = await engine.handle(new Request(engine.base + "/" + path), expanded);
        expect(rejected.status).toBe(422);
        const outcome: any = await rejected.json();
        expect(outcome.resourceType).toBe("OperationOutcome");
        expect(outcome.issue[0].diagnostics).toContain("edge budget");
        expect(outcome.entry).toBeUndefined();
      }
    },
    120_000
  );

  test("direct pages preserve source links, exclude late writes, and recheck grants", async () => {
    await seed(db, [
      task("early"),
      task("later", "early", "q"),
      task("latest", "early/_history/1", "arrived"),
    ].map((resource) => ({ scope: "public", resource })));
    const path = "Task?_id=early,later,latest&_sort=_id&_count=1&_include=Task:owner&_include=Task:part-of";
    const next = (b: Awaited<ReturnType<Engine["search"]>>) =>
      b.link.find((l) => l.relation === "next")!.url;

    // Start a writer before the reader, then commit after the first
    // page. Even a revision created inside a savepoint uses the top XID.
    const [cursor,typed,wildcard] = await db.begin(async (tx) => {
      await tx`insert into resource(key,kind,scope,current_version)
        values ('Practitioner/arrived','Practitioner','public',1)`;
      await tx.savepoint(async (sp) => {
        await sp`insert into revision(key,version,body)
          values ('Practitioner/arrived',1,'{"resourceType":"Practitioner","id":"arrived"}')`;
      });
      const first = (include: string) => engine.search(publicOnly, path.split("&_include=")[0] + include).then(next);
      return [
        next(await engine.search(publicOnly, path)),
        await first("&_include=Task:owner:Organization&_include=Task:part-of:Task"),
        await first("&_include=*"),
      ];
    });
    await transaction(
      db,
      { scope: "public", actor: "editor" },
      {
        resourceType: "Bundle",
        type: "transaction",
        entry: [task("later"), task("early", "a")].map((resource) => ({
          resource,
          request: { method: "PUT", url: "Task/" + resource.id },
        })),
      },
    );
    await expect(engine.search(all, cursor)).rejects.toThrow(/expired/);
    const second = await engine.search(publicOnly, cursor);
    expect(ids(second)).toEqual(["match later", "include early"]);
    expect(second.entry[1].resource.meta.versionId).toBe("1");
    const third = await engine.search(publicOnly, next(second));
    expect(ids(third)).toEqual(["match latest", "include early"]);
    expect(third.entry[1].resource.meta.versionId).toBe("1");
    for (const token of [typed, wildcard]) {
      await expect(engine.search(all, token)).rejects.toThrow(/expired/);
      const replay = await engine.search(publicOnly, token);
      expect(replay.entry).toEqual(second.entry);
      expect((await engine.search(publicOnly, next(replay))).entry).toEqual(third.entry);
    }
    const fresh = await engine.search(publicOnly, path + "&_offset=2");
    expect(ids(fresh)).toContain("include arrived");
  });

  test("reverse pages pin both edges and revisions, historical includes never traverse current links", async () => {
    const path =
      "Task?_id=first,last&_sort=_id&_count=1&_revinclude=Communication:part-of";
    const first = await engine.search(all, path);
    expect(ids(first)).toEqual(["match first"]);
    const next = first.link.find((l) => l.relation === "next")!.url;
    await transaction(
      db,
      { scope: "public", actor: "editor" },
      {
        resourceType: "Bundle",
        type: "transaction",
        entry: [
          task("last", "first"),
          {
            ...comment("after", "last"),
            sender: { reference: "Practitioner/p" },
          },
        ].map((resource) => ({
          resource,
          request: {
            method: "PUT",
            url: resource.resourceType + "/" + resource.id,
          },
        })),
      },
    );
    const replay = await engine.search(all, next);
    expect(ids(replay)).toEqual(["match last", "include before"]);
    expect(replay.entry[0].resource.partOf).toBeUndefined();
    expect(ids(await engine.search(all, path + "&_offset=1"))).toEqual([
      "match last",
      "include after",
    ]);
    const historical = await engine.search(
      all,
      "Task?_id=historic&_include:iterate=Task:part-of",
    );
    expect(ids(historical)).toEqual(["match historic", "include last"]);
    expect(historical.entry[1].resource.partOf).toBeUndefined();
  });

  test("compact Task and text windows agree with the full order on either side of a recent prefix", async () => {
    await seed(db, Array.from({length:552}, (_,i) => ({
      scope: i%40 === 0 ? "private" : "public",
      resource: {
        ...task("page-"+String(i).padStart(3, "0"), undefined, i%2 ? "q" : "p"),
        ...(i%50 ? {lastModified:"2026-05-02T12:00:00Z"} : {}),
        text: {status:"generated",div:'<div xmlns="http://www.w3.org/1999/xhtml">testwindow</div>'},
      },
    })));
    for (const grant of [publicOnly, { ...all, only:["Task/page-000","Practitioner/q"] }]) {
      for (const filter of ["status=requested", "_text=testwindow"]) {
        const path = "Task?"+filter+"&_sort=-modified,_id&_include=Task:owner:Practitioner&_elements=id&_count=9";
        for (const offset of [0,150,520,543]) {
          const q = path + "&_offset=" + offset;
          const complete = await engine.search(grant, q + "&_summary=false");
          const preview = await engine.search(grant, q + "&_total=none&_maxresults=9");
          expect(preview.entry).toEqual(complete.entry);
          if (offset === 520) expect(preview.entry.length).toBeGreaterThan(8);
        }
      }
    }
  });
  test("same-server local absolute and relative references agree across search, chains, _has, _include and _revinclude without conflating external servers or bypassing RLS", async () => {
    const localBase = "http://localhost/fhir";
    const otherHost = "https://other.example/fhir";
    const siblingBase = "http://localhost/fhir2";
    const dbUrl = new URL(dsn!);
    const admin = new SQL(dsn!);
    const dbName = "localref_" + crypto.randomUUID().replaceAll("-", "");
    try {
      await admin.unsafe("create database " + dbName);
    } finally {
      await admin.close();
    }
    dbUrl.pathname = "/" + dbName;
    const localDb = new SQL(dbUrl.href);
    await initialize(localDb);
    try {
      await seed(localDb, [
        {
          scope: "public",
          resource: {
            resourceType: "Practitioner",
            id: "pub-p",
            name: [{ family: "LocalSmith" }],
          },
        },
        {
          scope: "private",
          resource: {
            resourceType: "Practitioner",
            id: "priv-p",
            name: [{ family: "SecretSmith" }],
          },
        },
        {
          scope: "public",
          resource: {
            resourceType: "Device",
            id: "pub-p",
            status: "active",
          },
        },
        {
          scope: "public",
          resource: {
            resourceType: "Basic",
            id: "trk-1",
            code: { coding: [{ code: "tracker" }] },
          },
        },
        {
          scope: "public",
          resource: {
            resourceType: "Task",
            id: "rel-task",
            status: "requested",
            intent: "order",
            owner: { reference: "Practitioner/pub-p" },
            extension: [
              {
                url: "https://stoke.exe.xyz/fhir/StructureDefinition/issue-tracker",
                valueReference: { reference: "Basic/trk-1" },
              },
            ],
          },
        },
        {
          scope: "public",
          resource: {
            resourceType: "Task",
            id: "abs-task",
            status: "requested",
            intent: "order",
            owner: { reference: localBase + "/Practitioner/pub-p" },
            extension: [
              {
                url: "https://stoke.exe.xyz/fhir/StructureDefinition/issue-tracker",
                valueReference: { reference: localBase + "/Basic/trk-1" },
              },
            ],
          },
        },
        {
          scope: "public",
          resource: {
            resourceType: "Task",
            id: "abs-ver-task",
            status: "requested",
            intent: "order",
            owner: { reference: localBase + "/Practitioner/pub-p/_history/1" },
          },
        },
        {
          scope: "public",
          resource: {
            resourceType: "Task",
            id: "dev-task",
            status: "requested",
            intent: "order",
            owner: { reference: localBase + "/Device/pub-p" },
          },
        },
        {
          scope: "public",
          resource: {
            resourceType: "Task",
            id: "ext-task",
            status: "requested",
            intent: "order",
            owner: { reference: otherHost + "/Practitioner/pub-p" },
          },
        },
        {
          scope: "public",
          resource: {
            resourceType: "Task",
            id: "sib-task",
            status: "requested",
            intent: "order",
            owner: { reference: siblingBase + "/Practitioner/pub-p" },
          },
        },
        {
          scope: "public",
          resource: {
            resourceType: "Task",
            id: "priv-ref-task",
            status: "requested",
            intent: "order",
            owner: { reference: localBase + "/Practitioner/priv-p" },
          },
        },
        {
          scope: "public",
          resource: {
            resourceType: "Communication",
            id: "comm-abs",
            status: "completed",
            partOf: [{ reference: localBase + "/Task/abs-task" }],
            sender: { reference: localBase + "/Practitioner/pub-p" },
          },
        },
        {
          scope: "public",
          resource: {
            resourceType: "Communication",
            id: "comm-ext",
            status: "completed",
            partOf: [{ reference: otherHost + "/Task/abs-task" }],
            sender: { reference: otherHost + "/Practitioner/pub-p" },
          },
        },
      ]);

      const pubGrant = { actor: "pub", epoch: "1", scopes: ["public"] };
      const allGrant = { actor: "all", epoch: "1", scopes: ["public", "private"] };
      const matchIds = (b: any) =>
        b.entry.filter((e: any) => e.search?.mode === "match").map((e: any) => e.resource.id).sort();
      const incIds = (b: any) =>
        b.entry.filter((e: any) => e.search?.mode === "include").map((e: any) => `${e.resource.resourceType}/${e.resource.id}`).sort();

      for (const reader of [
        new Engine(localDb, localBase, undefined, "indexed"),
        new Engine(localDb, localBase, undefined, "extract"),
      ]) {
        const expected = ["abs-task", "abs-ver-task", "rel-task"];
        expect(matchIds(await reader.search(pubGrant, "Task?owner=Practitioner/pub-p"))).toEqual(expected);
        expect(matchIds(await reader.search(pubGrant, "Task?owner=" + encodeURIComponent(localBase + "/Practitioner/pub-p")))).toEqual(expected);
        expect(matchIds(await reader.search(pubGrant, "Task?owner:Practitioner=pub-p"))).toEqual(expected);
        expect(matchIds(await reader.search(pubGrant, "Task?owner:Device=pub-p"))).toEqual(["dev-task"]);

        expect(matchIds(await reader.search(pubGrant, "Task?owner=Practitioner/pub-p/_history/1"))).toEqual(["abs-ver-task"]);
        expect(matchIds(await reader.search(pubGrant, "Task?owner=" + encodeURIComponent(localBase + "/Practitioner/pub-p/_history/1")))).toEqual(["abs-ver-task"]);

        // Both Practitioner/pub-p and Device/pub-p are live visible targets -> ambiguous bare ID fails with 400 (R4-003).
        await expect(reader.search(pubGrant, "Task?owner=pub-p")).rejects.toMatchObject({ status: 400 });
        // Single-target bare ID (Task.tracker -> Basic) remains unambiguous.
        expect(matchIds(await reader.search(pubGrant, "Task?tracker=trk-1"))).toEqual(["abs-task", "rel-task"]);

        expect(matchIds(await reader.search(pubGrant, "Task?owner=" + encodeURIComponent(otherHost + "/Practitioner/pub-p")))).toEqual(["ext-task"]);
        expect(matchIds(await reader.search(pubGrant, "Task?owner=" + encodeURIComponent(siblingBase + "/Practitioner/pub-p")))).toEqual(["sib-task"]);

        expect(matchIds(await reader.search(pubGrant, "Task?owner:Practitioner.family=LocalSmith"))).toEqual(expected);
        expect(matchIds(await reader.search(pubGrant, "Task?owner:Practitioner.family=SecretSmith"))).toEqual([]);
        expect(matchIds(await reader.search(allGrant, "Task?owner:Practitioner.family=SecretSmith"))).toEqual(["priv-ref-task"]);

        expect(matchIds(await reader.search(pubGrant, "Task?_has:Communication:part-of:sender=Practitioner/pub-p"))).toEqual(["abs-task"]);

        expect(incIds(await reader.search(pubGrant, "Task?_id=abs-task,abs-ver-task,ext-task,sib-task&_include=Task:owner:Practitioner"))).toEqual(["Practitioner/pub-p"]);
        expect(incIds(await reader.search(pubGrant, "Task?_id=priv-ref-task&_include=Task:owner"))).toEqual([]);
        expect(incIds(await reader.search(allGrant, "Task?_id=priv-ref-task&_include=Task:owner"))).toEqual(["Practitioner/priv-p"]);

        expect(incIds(await reader.search(pubGrant, "Task?_id=abs-task&_revinclude=Communication:part-of"))).toEqual(["Communication/comm-abs"]);

        expect(matchIds(await reader.search(pubGrant, "Task?tracker=Basic/trk-1"))).toEqual(["abs-task", "rel-task"]);
        expect(matchIds(await reader.search(pubGrant, "Task?tracker=" + encodeURIComponent(localBase + "/Basic/trk-1")))).toEqual(["abs-task", "rel-task"]);
        expect(matchIds(await reader.search(pubGrant, "Task?tracker=Basic/trk-1&_summary=false"))).toEqual(["abs-task", "rel-task"]);
        // _filter NOT (tracker re ...) includes tasks with missing tracker (non-null boolean leaf)
        const notTrk = matchIds(await reader.search(pubGrant, "Task?_filter=" + encodeURIComponent("not (tracker re Basic/trk-1)")));
        expect(notTrk).toEqual(["abs-ver-task", "dev-task", "ext-task", "priv-ref-task", "sib-task"]);
        expect(notTrk).toEqual(
          matchIds(await reader.search(pubGrant, "Task?_summary=false&_filter=" + encodeURIComponent("not (tracker re Basic/trk-1)")))
        );
      }
      // Fixed-size SQL for 3 vs 1000 distinct trackers
      const small = plan("Task", new URLSearchParams({ tracker: "Basic/t1,Basic/t2,Basic/t3", _sort: "-modified" }), undefined, false, { base: localBase });
      const large = plan("Task", new URLSearchParams({ tracker: Array.from({ length: 1000 }, (_, i) => "Basic/t" + i).join(","), _sort: "-modified" }), undefined, false, { base: localBase });
      expect(large.sql).toBe(small.sql);
      expect(large.values.length).toBe(small.values.length);
    } finally {
      await localDb.close();
    }
  });

  test("R4-002 versioned chains emit an R4 warning on renamed/deleted visible targets without leaking inaccessible versions", async () => {
    const localBase = "http://localhost:9452/fhir";
    const dbName = "verchain_" + crypto.randomUUID().replaceAll("-", "");
    const admin = new SQL(dsn!);
    await admin.unsafe("create database " + dbName);
    await admin.close();
    const target = new URL(dsn!);
    target.pathname = "/" + dbName;
    const localDb = new SQL(target.href);
    const pubWriter = { actor: "writer", scope: "public" };
    const opsWriter = { actor: "writer", scope: "ops" };
    const pubGrant: Access = { actor: "pub", epoch: "1", scopes: ["public"] };
    const allGrant: Access = { actor: "all", epoch: "1", scopes: ["public", "ops"] };
    const outcomes = (b: any) => (b.entry ?? []).filter((e: any) => e.search?.mode === "outcome");
    const matches = (b: any) => (b.entry ?? []).filter((e: any) => e.search?.mode === "match").map((e: any) => e.resource.id).sort();
    const includes = (b: any) => (b.entry ?? []).filter((e: any) => e.search?.mode === "include").map((e: any) => `${e.resource.resourceType}/${e.resource.id}/_history/${e.resource.meta.versionId}`);
    try {
      await initialize(localDb);
      const reader = new Engine(localDb, localBase);
      // 1. Seed a private practitioner + public practitioner at v1 (still current -> NO warning).
      await seed(localDb, [
        { scope: "public", resource: { resourceType: "Practitioner", id: "steady", name: [{ family: "Steady" }] } },
        { scope: "public", resource: { resourceType: "Task", id: "t-steady", status: "requested", intent: "order", owner: { reference: "Practitioner/steady/_history/1" } } },
        { scope: "ops", resource: { resourceType: "Practitioner", id: "secret", name: [{ family: "HiddenOld" }] } },
        { scope: "public", resource: { resourceType: "Task", id: "t-secret-ref", status: "requested", intent: "order", owner: { reference: "Practitioner/secret/_history/1" } } },
      ]);
      // Update the hidden practitioner v1 -> v2 (in ops scope).
      await transaction(localDb, opsWriter, {
        resourceType: "Bundle",
        type: "transaction",
        entry: [{ request: { method: "PUT", url: "Practitioner/secret" }, resource: { resourceType: "Practitioner", id: "secret", name: [{ family: "HiddenNew" }] } }],
      });

      // Public reader sees steady at current v1 (no fallback) and cannot see secret -> ZERO warnings, ZERO leak!
      const steadyRes = await reader.handle(new Request(localBase + "/Task?owner:Practitioner.family=Steady"), pubGrant);
      const steadyBody: any = await steadyRes.json();
      expect(steadyRes.status).toBe(200);
      validateResource(steadyBody);
      expect(matches(steadyBody)).toEqual(["t-steady"]);
      expect(outcomes(steadyBody)).toEqual([]);

      const hiddenProbe: any = await (await reader.handle(new Request(localBase + "/Task?owner:Practitioner.family=HiddenOld"), pubGrant)).json();
      expect(hiddenProbe.total).toBe(0);
      expect(Object.hasOwn(hiddenProbe, "entry")).toBe(false);
      expect(outcomes(hiddenProbe)).toEqual([]);

      // Authorized ops reader sees secret v1 -> v2 fallback and receives an R4 warning.
      const opsRes: any = await (await reader.handle(new Request(localBase + "/Task?owner:Practitioner.family=HiddenNew"), allGrant)).json();
      validateResource(opsRes);
      expect(matches(opsRes)).toEqual(["t-secret-ref"]);
      expect(opsRes.total).toBe(1);
      expect(outcomes(opsRes)).toHaveLength(1);
      expect(outcomes(opsRes)[0].resource.issue[0]).toMatchObject({ severity: "warning", code: "not-supported" });

      // 2. Renamed visible owner (v1 OldName -> v2 NewName) + historical Task include terminality.
      await seed(localDb, [
        { scope: "public", resource: { resourceType: "Practitioner", id: "ren", name: [{ family: "OldName" }] } },
        { scope: "public", resource: { resourceType: "Task", id: "parent-v1", status: "requested", intent: "order", owner: { reference: "Practitioner/ren/_history/1" } } },
        { scope: "public", resource: { resourceType: "Task", id: "child-of-v1", status: "requested", intent: "order", partOf: [{ reference: "Task/parent-v1/_history/1" }] } },
      ]);
      await transaction(localDb, pubWriter, {
        resourceType: "Bundle",
        type: "transaction",
        entry: [
          { request: { method: "PUT", url: "Practitioner/ren" }, resource: { resourceType: "Practitioner", id: "ren", name: [{ family: "NewName" }] } },
          { request: { method: "PUT", url: "Task/parent-v1" }, resource: { resourceType: "Task", id: "parent-v1", status: "completed", intent: "order", owner: { reference: "Practitioner/steady" } } },
        ],
      });

      // Before any live Task points to Practitioner/ren/_history/1, no fallback warning is emitted.
      const beforeRen: any = await (await reader.handle(new Request(localBase + "/Task?owner:Practitioner.family=NewName"), pubGrant)).json();
      expect(matches(beforeRen)).toEqual([]);
      expect(outcomes(beforeRen)).toEqual([]);

      // Add a Task pointing at Practitioner/ren/_history/1 (local absolute URL) while ren is at v2 (NewName).
      await transaction(localDb, pubWriter, {
        resourceType: "Bundle",
        type: "transaction",
        entry: [{
          request: { method: "PUT", url: "Task/t-ren" },
          resource: { resourceType: "Task", id: "t-ren", status: "requested", intent: "order", owner: { reference: localBase + "/Practitioner/ren/_history/1" } },
        }],
      });

      // Both ordinary and _filter chains evaluate current v2 NewName and emit the R4 warning.
      for (const path of [
        "/Task?owner:Practitioner.family=NewName",
        "/Task?_filter=" + encodeURIComponent("owner:Practitioner.family eq NewName"),
      ]) {
        const res = await reader.handle(new Request(localBase + path), pubGrant);
        const body: any = await res.json();
        expect(res.status, path).toBe(200);
        validateResource(body);
        expect(matches(body), path).toEqual(["t-ren"]);
        expect(body.total, path).toBe(1);
        expect(outcomes(body), path).toHaveLength(1);
      }

      const renNew: any = await (await reader.handle(new Request(localBase + "/Task?owner:Practitioner.family=NewName&_include=Task:owner&_elements=status"), pubGrant)).json();
      validateResource(renNew);
      expect(renNew.total).toBe(1);
      expect(matches(renNew)).toEqual(["t-ren"]);
      expect(includes(renNew)).toEqual(["Practitioner/ren/_history/1"]);
      expect(outcomes(renNew)).toHaveLength(1);
      expect(outcomes(renNew)[0].fullUrl).toMatch(/^urn:uuid:[0-9a-f-]+$/i);
      expect(outcomes(renNew)[0].resource.issue[0].diagnostics).toBe(
        "This search uses current versions of linked resources. Results may differ for links to older versions."
      );
      expect(outcomes(renNew)[0].resource.meta).toBeUndefined(); // _elements leaves OperationOutcome untouched
      // Internal engine.search() preserves pure match entries for JS callers without outcome entries.
      const internalRen = await reader.search(pubGrant, "Task?owner:Practitioner.family=NewName");
      expect(internalRen.entry.map((e: any) => e.resource.id)).toEqual(["t-ren"]);

      // _count=0 and _summary=count suppress outcome entries and omit Bundle.entry.
      for (const countPath of [
        "/Task?owner:Practitioner.family=NewName&_count=0",
        "/Task?owner:Practitioner.family=NewName&_summary=count",
      ]) {
        const cBody: any = await (await reader.handle(new Request(localBase + countPath), pubGrant)).json();
        validateResource(cBody);
        expect(cBody.total, countPath).toBe(1);
        expect(Object.hasOwn(cBody, "entry"), countPath).toBe(false);
      }

      // _count=1 continuation preserves matches, total, and outcome fullUrl across pages.
      await transaction(localDb, pubWriter, {
        resourceType: "Bundle",
        type: "transaction",
        entry: [{
          request: { method: "PUT", url: "Task/t-ren-2" },
          resource: { resourceType: "Task", id: "t-ren-2", status: "requested", intent: "order", owner: { reference: "Practitioner/ren" } },
        }],
      });
      const p1: any = await (await reader.handle(new Request(localBase + "/Task?owner:Practitioner.family=NewName&_sort=_id&_count=1"), pubGrant)).json();
      validateResource(p1);
      expect(p1.total).toBe(2);
      expect(matches(p1)).toEqual(["t-ren"]);
      expect(outcomes(p1)).toHaveLength(1);
      expect(outcomes(p1)[0].fullUrl).toMatch(/^urn:uuid:[0-9a-f-]+$/i);
      const nextUrl = p1.link.find((l: any) => l.relation === "next")?.url;
      expect(nextUrl).toBeDefined();
      const p2: any = await (await reader.handle(new Request(nextUrl), pubGrant)).json();
      validateResource(p2);
      expect(p2.total).toBe(2);
      expect(matches(p2)).toEqual(["t-ren-2"]);
      expect(outcomes(p2)).toHaveLength(1);
      expect(outcomes(p2)[0].fullUrl).toMatch(/^urn:uuid:[0-9a-f-]+$/i);

      const renOld: any = await (await reader.handle(new Request(localBase + "/Task?owner:Practitioner.family=OldName"), pubGrant)).json();
      validateResource(renOld);
      expect(renOld.total).toBe(0);
      expect(matches(renOld)).toEqual([]);
      expect(outcomes(renOld)).toHaveLength(1);
      expect(outcomes(renOld)[0].fullUrl).toMatch(/^urn:uuid:[0-9a-f-]+$/i);

      // Historical include traversal remains terminal (parent-v1/_history/1 is included, but its v1/v2 owner is NOT iteratively traversed).
      const iterBody: any = await (await reader.handle(new Request(localBase + "/Task?_id=child-of-v1&_include=Task:part-of&_include:iterate=Task:owner"), pubGrant)).json();
      validateResource(iterBody);
      expect(includes(iterBody)).toEqual(["Task/parent-v1/_history/1"]);

      // 3. Isolate deleted visible target test by deleting t-ren first so no renamed-owner edge remains.
      await transaction(localDb, pubWriter, {
        resourceType: "Bundle",
        type: "transaction",
        entry: [{ request: { method: "DELETE", url: "Task/t-ren" } }],
      });
      const cleared: any = await (await reader.handle(new Request(localBase + "/Task?owner:Practitioner.family=NewName"), pubGrant)).json();
      expect(outcomes(cleared)).toEqual([]);

      await seed(localDb, [
        { scope: "public", resource: { resourceType: "Practitioner", id: "del", name: [{ family: "Gone" }] } },
        { scope: "public", resource: { resourceType: "Task", id: "t-del", status: "requested", intent: "order", owner: { reference: "Practitioner/del/_history/1" } } },
      ]);
      await transaction(localDb, pubWriter, {
        resourceType: "Bundle",
        type: "transaction",
        entry: [{ request: { method: "DELETE", url: "Practitioner/del" } }],
      });
      const delChain: any = await (await reader.handle(new Request(localBase + "/Task?owner:Practitioner.family=Gone"), pubGrant)).json();
      validateResource(delChain);
      expect(delChain.total).toBe(0);
      expect(outcomes(delChain)).toHaveLength(1);
      expect(outcomes(delChain)[0].fullUrl).toMatch(/^urn:uuid:[0-9a-f-]+$/i);
      const delInc: any = await (await reader.handle(new Request(localBase + "/Task?_id=t-del&_include=Task:owner"), pubGrant)).json();
      expect(includes(delInc)).toEqual(["Practitioner/del/_history/1"]);
    } finally {
      await localDb.close();
      const drop = new SQL(dsn!);
      await drop.unsafe("drop database " + dbName);
      await drop.close();
    }
  });

  test("R4-003 rejects ambiguous bare reference IDs across visible live targets without disclosing hidden collisions", async () => {
    const localBase = "http://localhost:9453/fhir";
    const dbName = "ambig_" + crypto.randomUUID().replaceAll("-", "");
    const admin = new SQL(dsn!);
    await admin.unsafe("create database " + dbName);
    await admin.close();
    const target = new URL(dsn!);
    target.pathname = "/" + dbName;
    const localDb = new SQL(target.href);
    const pubGrant: Access = { actor: "pub", epoch: "1", scopes: ["public"] };
    const allGrant: Access = { actor: "all", epoch: "1", scopes: ["public", "ops"] };
    const pubWriter = { actor: "writer", scope: "public" };
    const opsWriter = { actor: "writer", scope: "ops" };
    const matchIds = (b: any) =>
      (b.entry ?? []).filter((e: any) => e.search?.mode === "match").map((e: any) => e.resource.id).sort();
    const incIds = (b: any) =>
      (b.entry ?? []).filter((e: any) => e.search?.mode === "include").map((e: any) => `${e.resource.resourceType}/${e.resource.id}`).sort();
    try {
      await initialize(localDb);
      const reader = new Engine(localDb, localBase);
      await seed(localDb, [
        // Shared visible ID across Practitioner and Device
        { scope: "public", resource: { resourceType: "Practitioner", id: "shared-123", name: [{ family: "Shared" }] } },
        { scope: "public", resource: { resourceType: "Device", id: "shared-123" } },
        { scope: "public", resource: { resourceType: "Task", id: "t-prac", status: "requested", intent: "order", owner: { reference: "Practitioner/shared-123" } } },
        { scope: "public", resource: { resourceType: "Task", id: "t-dev", status: "requested", intent: "order", owner: { reference: "Device/shared-123" } } },
        { scope: "public", resource: { resourceType: "Task", id: "t-child", status: "requested", intent: "order", partOf: [{ reference: "Task/t-prac" }] } },
        // Unique visible ID (only Practitioner/uniq-1 exists)
        { scope: "public", resource: { resourceType: "Practitioner", id: "uniq-1", name: [{ family: "Unique" }] } },
        { scope: "public", resource: { resourceType: "Task", id: "t-uniq", status: "requested", intent: "order", owner: { reference: "Practitioner/uniq-1" } } },
        // Deleted second target: Practitioner/del-col live + Device/del-col deleted -> unambiguous
        { scope: "public", resource: { resourceType: "Practitioner", id: "del-col", name: [{ family: "LiveOnly" }] } },
        { scope: "public", resource: { resourceType: "Device", id: "del-col" } },
        { scope: "public", resource: { resourceType: "Task", id: "t-del-col", status: "requested", intent: "order", owner: { reference: "Practitioner/del-col" } } },
        // External URL with same suffix
        { scope: "public", resource: { resourceType: "Task", id: "t-ext", status: "requested", intent: "order", owner: { reference: "https://other.example/fhir/Practitioner/shared-123" } } },
        // Hidden-collision baseline: public Practitioner/hid-123 + public Task pointing to Practitioner/hid-123
        // + public Task already carrying a dangling/hidden reference string Device/hid-123
        { scope: "public", resource: { resourceType: "Practitioner", id: "hid-123", name: [{ family: "Visible" }] } },
        { scope: "public", resource: { resourceType: "Task", id: "t-hid-prac", status: "requested", intent: "order", owner: { reference: "Practitioner/hid-123" } } },
        { scope: "public", resource: { resourceType: "Task", id: "t-hid-pubsrc", status: "requested", intent: "order", owner: { reference: "Device/hid-123" } } },
      ]);
      await transaction(localDb, pubWriter, {
        resourceType: "Bundle",
        type: "transaction",
        entry: [{ request: { method: "DELETE", url: "Device/del-col" } }],
      });

      // Nonexistent, unique, deleted-collision, typed and external queries all succeed (200).
      expect(matchIds(await reader.search(pubGrant, "Task?owner=nonexistent"))).toEqual([]);
      expect(matchIds(await reader.search(pubGrant, "Task?owner=uniq-1"))).toEqual(["t-uniq"]);
      expect(matchIds(await reader.search(pubGrant, "Task?owner=del-col"))).toEqual(["t-del-col"]);
      expect(matchIds(await reader.search(pubGrant, "Task?owner=Practitioner/shared-123"))).toEqual(["t-prac"]);
      expect(matchIds(await reader.search(pubGrant, "Task?owner:Practitioner=shared-123"))).toEqual(["t-prac"]);
      expect(matchIds(await reader.search(pubGrant, "Task?owner=Device/shared-123"))).toEqual(["t-dev"]);
      expect(matchIds(await reader.search(pubGrant, "Task?owner:Device=shared-123"))).toEqual(["t-dev"]);
      expect(matchIds(await reader.search(pubGrant, "Task?_filter=" + encodeURIComponent("owner re Practitioner/shared-123")))).toEqual(["t-prac"]);
      expect(matchIds(await reader.search(pubGrant, "Task?owner=" + encodeURIComponent("https://other.example/fhir/Practitioner/shared-123")))).toEqual(["t-ext"]);

      // Visible collision (Practitioner/shared-123 + Device/shared-123) fails with 400 across ordinary, :not, _filter re, nested chains and counts.
      for (const bad of [
        "/Task?owner=shared-123",
        "/Task?owner=uniq-1,shared-123",
        "/Task?owner:not=shared-123",
        "/Task?owner=shared-123&_summary=count",
        "/Task?owner=shared-123&_count=0",
        "/Task?_filter=" + encodeURIComponent("owner re shared-123"),
        "/Task?part-of.owner=shared-123",
        "/Task?_has:Task:part-of:owner=shared-123",
        "/Task/$or?branch=" + encodeURIComponent("Task?owner=shared-123"),
      ]) {
        const res = await reader.handle(new Request(localBase + bad), pubGrant);
        expect(res.status, bad).toBe(400);
        const body: any = await res.json();
        expect(body.resourceType, bad).toBe("OperationOutcome");
      }

      // Compare public reader BEFORE and AFTER adding hidden ops Device/hid-123 + ops Task:
      // status, total, matched IDs, and includes must be 100% identical (zero disclosure).
      const probeHidden = async () => {
        const res = await reader.handle(new Request(localBase + "/Task?owner=hid-123&_include=Task:owner&_sort=_id"), pubGrant);
        const body: any = await res.json();
        const cnt = await reader.handle(new Request(localBase + "/Task?owner=hid-123&_summary=count"), pubGrant);
        const cntBody: any = await cnt.json();
        return { status: res.status, total: body.total, matches: matchIds(body), includes: incIds(body), countStatus: cnt.status, countTotal: cntBody.total };
      };
      const beforeHidden = await probeHidden();
      expect(beforeHidden).toEqual({
        status: 200,
        total: 2,
        matches: ["t-hid-prac", "t-hid-pubsrc"],
        includes: ["Practitioner/hid-123"],
        countStatus: 200,
        countTotal: 2,
      });

      await transaction(localDb, opsWriter, {
        resourceType: "Bundle",
        type: "transaction",
        entry: [
          { request: { method: "PUT", url: "Device/hid-123" }, resource: { resourceType: "Device", id: "hid-123" } },
          { request: { method: "PUT", url: "Task/t-hid-ops" }, resource: { resourceType: "Task", id: "t-hid-ops", status: "requested", intent: "order", owner: { reference: "Device/hid-123" } } },
        ],
      });

      const afterHidden = await probeHidden();
      expect(afterHidden).toEqual(beforeHidden);

      // Authorized all-scopes reader now sees BOTH Practitioner/hid-123 and Device/hid-123 -> 400 on bare ID, 200 on typed disambiguation.
      const opsBare = await reader.handle(new Request(localBase + "/Task?owner=hid-123"), allGrant);
      expect(opsBare.status).toBe(400);
      expect(matchIds(await reader.search(allGrant, "Task?owner:Practitioner=hid-123"))).toEqual(["t-hid-prac"]);
      expect(matchIds(await reader.search(allGrant, "Task?owner:Device=hid-123"))).toEqual(["t-hid-ops", "t-hid-pubsrc"]);

      // Ambiguous forward chain types fail statically regardless of data visibility.
      const ambigChain = await reader.handle(new Request(localBase + "/Task?owner.identifier=x"), pubGrant);
      expect(ambigChain.status).toBe(400);
      const typedChain = await reader.handle(new Request(localBase + "/Task?owner:Practitioner.identifier=x"), pubGrant);
      expect(typedChain.status).toBe(200);

      // Bounded bare-reference probes: deduped repeats & all-miss within budget succeed; exceeding 4,096 distinct (type,id) probes returns 422 before SQL.
      const repeatedSame = Array(50).fill("uniq-1").join(",");
      expect((await reader.handle(new Request(localBase + "/Basic?subject=" + repeatedSame), pubGrant)).status).toBe(200);
      const manyMisses = Array.from({ length: 20 }, (_, i) => "miss-" + i).join(",");
      expect((await reader.handle(new Request(localBase + "/Task?owner=" + manyMisses + "&owner=" + manyMisses), pubGrant)).status).toBe(200);
      // 30 distinct IDs * 145 targets on Basic.subject = 4,350 > 4,096 -> 422 before SQL.
      const tooManyBasic = Array.from({ length: 30 }, (_, i) => "id-" + i).join(",");
      expect((await reader.handle(new Request(localBase + "/Basic?subject=" + tooManyBasic), pubGrant)).status).toBe(422);
      // Cumulative budget across Task/$or branches: 2 branches * 300 distinct IDs * 8 targets = 4,800 > 4,096 -> 422,
      // while repeating the same 300 IDs across 2 branches deduplicates to 2,400 <= 4,096 -> 200.
      const b1 = Array.from({ length: 300 }, (_, i) => "a-" + i).join(",");
      const b2 = Array.from({ length: 300 }, (_, i) => "b-" + i).join(",");
      const overBranches = new URLSearchParams([
        ["branch", "Task?owner=" + b1],
        ["branch", "Task?owner=" + b2],
      ]);
      expect((await reader.handle(new Request(localBase + "/Task/$or?" + overBranches), pubGrant)).status).toBe(422);
      const dedupBranches = new URLSearchParams([
        ["branch", "Task?owner=" + b1],
        ["branch", "Task?owner=" + b1],
      ]);
      expect((await reader.handle(new Request(localBase + "/Task/$or?" + dedupBranches), pubGrant)).status).toBe(200);
    } finally {
      await localDb.close();
      const drop = new SQL(dsn!);
      await drop.unsafe("drop database " + dbName);
      await drop.close();
    }
  });
});


test("element prefixes are R4 resource types and select root properties only", () => {
  for (const bad of ["BadType.id", ".id", "Task.", "Task.owner.reference", "Task.partOf[0]", "Task.value[x]"])
    expect(() => plan("Task", new URLSearchParams({_elements:bad}))).toThrow(SearchError);
});
