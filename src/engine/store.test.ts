import visibility from "./oracle/visibility.json";
import { SQL } from "bun";
import { test, describe, beforeAll, afterAll, expect } from "bun:test";
import { Engine, initialize, seed } from "./store";
import { cases, records, evaluate } from "./oracle";
const url = process.env.ENGINE_TEST_DB;
function stamp({ resource, scope }: typeof records[number]) {
  return {
    scope,
    resource: {
      ...resource,
      meta: { lastUpdated: "2026-01-01T00:00:00Z", ...resource.meta },
    },
  };
}
async function fresh() {
  const name = "fixture_" + crypto.randomUUID().replaceAll("-", "");
  const admin = new SQL(url!);
  try {
    await admin.unsafe("create database " + name);
  } finally {
    await admin.close();
  }
  const dsn = new URL(url!);
  dsn.pathname = "/" + name;
  const db = new SQL(dsn.href, { max: 4 });
  await initialize(db);
  return { db, dsn: dsn.href };
}
test.skipIf(!url)(
  "streamed imports agree across batch sizes and roll back flushed batches",
  async () => {
    const a = await fresh(),
      b = await fresh();
    const inputs = records.map(({ scope, resource }) => ({
      scope,
      resource: {
        ...resource,
        meta: { ...resource.meta, lastUpdated: "2026-01-01T00:00:00Z" },
      },
    }));
    async function* stream() {
      yield* inputs;
    }
    try {
      await expect(seed(a.db, [...inputs, inputs[0]], 2)).rejects.toThrow();
      expect(await a.db`select key from resource`).toHaveLength(0);
      await seed(a.db, stream(), 3);
      await seed(b.db, inputs, 1);
      const snapshot = async (db: SQL) => ({
        resource: await db`select * from resource order by key`,
        revision:
          await db`select key, version, body from revision order by key`,
        terms: await db`select * from term order by key, ordinal`,
      });
      expect(await snapshot(a.db)).toEqual(await snapshot(b.db));
    } finally {
      await Promise.all([a.db.close(), b.db.close()]);
    }
  }
);
describe.skipIf(!url)("PostgreSQL isolation", () => {
  let db: SQL, engine: Engine;
  const base = "http://localhost/fhir";
  beforeAll(async () => {
    db = (await fresh()).db;
    await seed(db, records.map(stamp));
    engine = new Engine(db, base);
  });
  afterAll(async () => {
    await db.close();
  });
  for (const c of cases)
    test(c.name, async () => {
      const access = {
        actor: c.name,
        epoch: "1",
        scopes: c.scopes,
        only: c.only,
      };
      let path: string | undefined = c.path;
      const matches: string[] = [],
        included = new Set<string>();
      while (path) {
        const b = await engine.search(access, path);
        expect(b.total).toBe(c.expected.length);
        for (const e of b.entry) {
          const id = e.resource.resourceType + "/" + e.resource.id;
          if (e.search.mode === "match") matches.push(id);
          else included.add(id);
        }
        path = b.link.find((l) => l.relation === "next")?.url;
        if (matches.length > c.expected.length) throw Error("Repeated page");
      }
      const summary = new URL(c.path, base + "/");
      summary.searchParams.set("_summary", "count");
      const counted = await engine.search(access, summary.href);
      expect(counted.total).toBe(matches.length);
      expect(counted.entry).toHaveLength(0);
      expect(counted.link).toHaveLength(1);
      expect(matches).toEqual(c.expected);
      expect(matches).toEqual(evaluate(c));
      expect([...included]).toEqual(c.includes ?? []);
    });
  // Build each comparison database from an explicit list of visible keys.
  // No policy resolver, scope label or delegation filter participates in
  // building the reference projection. Even private rows become public there.
  for (const [persona, extra] of Object.entries(visibility.additional)) {
    test("physical projection agrees page by page for " + persona, async () => {
      const keys = new Set([...visibility.public, ...extra]);
      const selected = records.filter(({ resource: r }) =>
        keys.has(r.resourceType + "/" + r.id)
      );
      expect(selected.length).toBe(keys.size);
      const scenarios = cases.filter(
        (c) =>
          (visibility.examples as Record<string, string>)[c.name] === persona
      );
      expect(scenarios.length).toBeGreaterThan(0);
      const copy = (await fresh()).db;
      try {
        await seed(
          copy,
          selected
            .toReversed()
            .map(stamp)
            .map(({ resource }) => ({ resource, scope: "public" }))
        );
        const reference = new Engine(copy, base, undefined, "extract", "array");
        for (const c of scenarios) {
          const access = {
            actor: c.name,
            epoch: "1",
            scopes: c.scopes,
            only: c.only,
          };
          let path: string | undefined = c.path,
            slow: string | undefined = path;
          const seen: string[] = [];
          while (path && slow) {
            const a = await engine.search(access, path);
            const b = await reference.search(
              { actor: "reader", epoch: "1", scopes: ["public"] },
              slow
            );
            expect(a.total).toBe(b.total);
            expect(a.entry).toEqual(b.entry);
            for (const entry of a.entry)
              if (entry.search.mode === "match")
                seen.push(
                  entry.resource.resourceType + "/" + entry.resource.id
                );
            expect(seen.length).toBeLessThanOrEqual(c.expected.length);
            path = a.link.find((l) => l.relation === "next")?.url;
            slow = b.link.find((l) => l.relation === "next")?.url;
            expect(!!path).toBe(!!slow);
          }
          expect(seen).toEqual(c.expected);
        }
      } finally {
        await copy.close();
      }
    });
  }
  test("each search and history continuation resolves policy inside its read snapshot", async () => {
    for (const path of ["Task", "Task/_history", "_history"]) {
      let epoch = "1";
      let calls = 0;
      const resolve = async (tx: import("bun").TransactionSQL) => {
        calls++;
        const [settings] =
          await tx`select current_setting('transaction_isolation') as isolation,
          current_setting('transaction_read_only') as readonly`;
        expect(settings.isolation).toBe("repeatable read");
        expect(settings.readonly).toBe("on");
        return { actor: "viewer", scopes: ["public"], epoch };
      };
      const first = await engine.handle(
        new Request(base + "/" + path + "?_count=1"),
        resolve
      );
      const body: any = await first.json();
      const next = new Request(
        body.link.find((l: any) => l.relation === "next").url
      );
      epoch = "2";
      expect((await engine.handle(next, resolve)).status).toBe(410);
      expect(calls).toBe(2);
    }
  });
  test("cursor binding and hidden additions over HTTP", async () => {
    const access = { actor: "viewer", epoch: "1", scopes: ["public"] };
    const req = new Request(
      base + "/Task?_sort=-authored-on&_include=Task:owner&_count=1"
    );
    const first: any = await (await engine.handle(req, access)).json();
    const next = new Request(first.link[1].url);
    for (const changed of [{ actor: "other" }, { epoch: "2" }, { scopes: [] }])
      expect(
        (await engine.handle(next, { ...access, ...changed })).status
      ).toBe(410);
    await seed(
      db,
      Array.from({ length: 100 }, (_, i) => ({
        scope: "admin",
        resource: {
          resourceType: "Task",
          id: "new" + i,
          owner: { reference: "Practitioner/drew" },
          intent: "order",
          status: "requested",
          authoredOn: "2027-01-01",
        },
      }))
    );
    const again: any = await (await engine.handle(req, access)).json();
    expect(again.total).toBe(first.total);
    expect(again.entry).toEqual(first.entry);
    expect((await engine.handle(next, access)).status).toBe(200);
  });
});

import { decisionFixtures } from "./decisions";
import { commitDecision } from "./commit";
import { taskToIssue } from "../model";

describe.skipIf(!url)("Committed workflow decisions", () => {
  let db: SQL;
  const access = { actor: "chair", scopes: ["public"], epoch: "1" };
  const base = "http://localhost/fhir";
  let dsn: string;
  afterAll(async () => {
    await db?.close();
  });
  async function start() {
    const f = await decisionFixtures();
    await db?.close();
    ({ db, dsn } = await fresh());
    await seed(
      db,
      f.seed.map((resource) => ({ resource, scope: "public" }))
    );
    return f.submissions;
  }
  test("execute live workflow and recheck the session before receipt replay", async () => {
    const { transition } = await import("./transition");
    const steps = await start();
    for (const step of [steps.change, steps.reopen, steps.revote]) {
      const { actor, device, key, expected, bundle } = step;
      let alive = true;
      const auth = {
        scope: "public",
        practitioner: actor,
        device,
        authenticate: async () =>
          alive
            ? {
                principal: { actor, practitioner: actor, epoch: "1" },
                method: device ? ("token" as const) : ("picked" as const),
                agent: device
                  ? {
                      device: device.split("/")[1],
                      owner: actor.split("/")[1],
                      token: "fixture",
                      label: "Fixture",
                      scope: { kind: "issue" as const, id: "feedback" },
                    }
                  : undefined,
              }
            : null,
      };
      const answer = bundle.entry[1].resource;
      const request = {
        task: "Task/feedback",
        ifMatch: bundle.entry[0].request.ifMatch,
        transition: expected.transition,
        key,
        questionnaireResponse: {
          resourceType: "QuestionnaireResponse",
          status: "completed",
          questionnaire: answer.questionnaire,
          item: answer.item,
        },
      };
      const result = await transition(db, auth, request);
      expect(result.entry[0].resource.status).toBe(expected.taskStatus);
      expect(result.entry[2].resource.agent[0].who.reference).toBe(actor);
      expect(result.entry[2].resource.agent[1]?.who.reference).toBe(device);
      expect(await transition(db, auth, request)).toEqual(result);
      alive = false;
      await expect(transition(db, auth, request)).rejects.toMatchObject({
        status: 401,
      });
    }
    expect(await db`select * from outbox`).toHaveLength(9);
  });
  test("live competing workflow commands have one winner and one stale precondition", async () => {
    const { transition } = await import("./transition");
    const { change, competing } = await start();
    const outcomes = await Promise.allSettled(
      [change, competing].map(({ actor, key, bundle, expected }) => {
        const answer = bundle.entry[1].resource;
        return transition(
          db,
          {
            scope: "public",
            practitioner: actor,
            authenticate: async () => ({
              principal: { actor, practitioner: actor, epoch: "1" },
              method: "picked",
            }),
          },
          {
            task: "Task/feedback",
            ifMatch: 'W/"1"',
            key,
            transition: expected.transition,
            questionnaireResponse: {
              resourceType: "QuestionnaireResponse",
              status: "completed",
              questionnaire: answer.questionnaire,
              item: answer.item,
            },
          }
        );
      })
    );
    expect(outcomes.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.find((x) => x.status === "rejected")?.reason.status).toBe(
      412
    );
    expect(await db`select * from outbox`).toHaveLength(3);
  });
  test("a malformed final write rolls back versions, terms, receipt and pending deliveries", async () => {
    const { change } = await start();
    const broken = structuredClone(change);
    delete broken.bundle.entry[2].resource.recorded;
    await expect(commitDecision(db, "public", broken)).rejects.toThrow(
      "recorded"
    );
    const engine = new Engine(db, base);
    expect((await engine.read(access, "Task/feedback")).meta.versionId).toBe(
      "1"
    );
    expect((await engine.search(access, "Task?status=accepted")).total).toBe(1);
    expect(await db`select * from receipt`).toHaveLength(0);
    expect(await db`select * from outbox`).toHaveLength(0);
    await commitDecision(db, "public", change);
    await expect(commitDecision(db, "public", broken)).rejects.toMatchObject({
      status: 409,
    });
  });
  test("one winner, retry and no losing side effects", async () => {
    const { change, competing } = await start();
    const inputs = [change, competing];
    const results = await Promise.allSettled(
      inputs.map((i) => commitDecision(db, "public", i))
    );
    const success = results.findIndex((r) => r.status === "fulfilled");
    if (success < 0) throw (results[0] as PromiseRejectedResult).reason;
    expect(results[1 - success]).toMatchObject({
      status: "rejected",
      reason: { status: 412 },
    });
    expect(await commitDecision(db, "public", inputs[success])).toEqual(
      (results[success] as PromiseFulfilledResult<any>).value
    );
    const [counts] =
      await db`select (select count(*)::int from revision where key='Task/feedback') as task,
    (select count(*)::int from resource where kind='QuestionnaireResponse') as answers,
    (select count(*)::int from resource where kind='Provenance') as proofs,
    (select count(*)::int from outbox) as events`;
    expect(counts).toEqual({ task: 2, answers: 1, proofs: 1, events: 3 });
  });
  test("reopen, revote and resolve exact evidence after reconnect", async () => {
    const { change, reopen, revote } = await start();
    const inputs = [change, reopen, revote];
    const saved = [];
    for (const request of inputs)
      saved.push(await commitDecision(db, "public", request));
    await db.close();
    db = new SQL(dsn);
    const engine = new Engine(db, base);
    expect(await commitDecision(db, "public", change)).toEqual(saved[0]);
    for (const mode of ["indexed", "extract"] as const) {
      const reader = new Engine(db, base, undefined, mode);
      const evidence = await reader.search(
        access,
        "Provenance?target=Task/feedback&_include=Provenance:target"
      );
      expect(evidence.total).toBe(3);
      const tasks = evidence.entry.filter(
        (e) => e.resource.resourceType === "Task"
      );
      expect(tasks.map((e) => e.resource.meta.versionId).sort()).toEqual([
        "2",
        "3",
        "4",
      ]);
      const exact = await reader.search(
        access,
        "Provenance?target=Task/feedback/_history/2&_include=Provenance:target"
      );
      expect(exact.total).toBe(1);
      expect(
        exact.entry.find((e) => e.resource.resourceType === "Task")?.resource
          .meta.versionId
      ).toBe("2");
      expect(
        (
          await reader.search(
            access,
            "Task?_has:Provenance:target:_id=" + exact.entry[0].resource.id
          )
        ).total
      ).toBe(1);
      expect(
        (await reader.search(access, "Provenance?target:Task._id=feedback"))
          .total
      ).toBe(3);
    }
    const history = await engine.read(access, "Task/feedback/_history");
    expect(history.total).toBe(4);
    for (const [i, { expected: e }] of inputs.entries()) {
      const paths = saved[i].entry.map((r: any) => r.response.location);
      const [task, answer, proof] = await Promise.all(
        paths.map((k: string) => engine.read(access, k))
      );
      expect(taskToIssue(task).status).toBe(e.to);
      expect(taskToIssue(task).resolution ?? null).toBe(e.resolution);
      expect(answer.questionnaire.endsWith("|1")).toBe(true);
      expect(proof.target.map((t: any) => t.reference)).toEqual(
        paths.slice(0, 2)
      );
      expect(proof.entity[0].what.reference).toBe(paths[1]);
      expect(JSON.stringify(proof.agent)).toContain(e.actor);
      if (e.device) expect(JSON.stringify(proof.agent)).toContain(e.device);
      const http = await engine.handle(
        new Request(base + "/" + paths[0]),
        access
      );
      expect(http.headers.get("etag")).toBe('W/"' + (i + 2) + '"');
    }
  });
});

import { transaction } from "./commit";
describe.skipIf(!url)("FHIR write graph", () => {
  test("create by identifier concurrently, retry, then delete in graph order", async () => {
    const { db } = await fresh();
    try {
      const engine = new Engine(db, "http://localhost/fhir");
      const writer = { scope: "public", actor: "fixture" };
      const access = { actor: "reader", epoch: "1", scopes: ["public"] };
      const submit = (...entry: any[]) =>
        transaction(db, writer, {
          resourceType: "Bundle",
          type: "transaction",
          entry,
        });
      const person = {
        fullUrl: "urn:uuid:00000000-0000-4000-8000-000000000001",
        request: {
          method: "POST",
          url: "Practitioner",
          ifNoneExist: "identifier=urn:fixture|123",
        },
        resource: {
          resourceType: "Practitioner",
          identifier: [{ system: "urn:fixture", value: "123" }],
        },
      };
      const results = await Promise.all([submit(person), submit(person)]);
      expect(results.map((r) => r.entry[0].response.status).sort()).toEqual([
        "200 OK",
        "201 Created",
      ]);
      const key = "Practitioner/" + results[0].entry[0].resource.id;
      const task = {
        request: { method: "PUT", url: "Task/one", ifNoneMatch: "*" },
        resource: {
          resourceType: "Task",
          id: "one",
          intent: "order",
          status: "requested",
          owner: { reference: person.fullUrl },
        },
      };
      await submit(task, person);
      expect((await engine.read(access, "Task/one")).owner.reference).toBe(key);
      await expect(submit(task, person)).rejects.toMatchObject({ status: 412 });
      const drop = (url: string) => ({ request: { method: "DELETE", url } });
      await expect(submit(drop(key))).rejects.toMatchObject({ status: 409 });
      await submit(drop(key), drop("Task/one"));
      expect((await engine.search(access, "Task")).total).toBe(0);
      await expect(engine.read(access, "Task/one")).rejects.toMatchObject({
        status: 410,
      });
      expect(
        (await engine.read(access, "Task/one/_history/1")).owner.reference
      ).toBe(key);
      expect(
        (await engine.read(access, "Task/one/_history")).entry[0].request.method
      ).toBe("DELETE");
    } finally {
      await db.close();
    }
  });
  test("same transaction cannot publish a restricted target or use stale dependencies", async () => {
    const { db } = await fresh();
    try {
      await seed(db, [
        { scope: "ops", resource: { resourceType: "Practitioner", id: "p" } },
      ]);
      const source = {
        resourceType: "Bundle",
        type: "transaction",
        entry: [
          {
            request: { method: "POST", url: "Task" },
            resource: {
              resourceType: "Task",
              intent: "order",
              status: "requested",
              owner: { reference: "Practitioner/p" },
            },
          },
        ],
      };
      const writer = { actor: "host", scope: "public" };
      await expect(transaction(db, writer, source)).rejects.toMatchObject({
        status: 422,
      });
      await expect(
        transaction(
          db,
          { ...writer, scope: "ops", dependencies: { "Practitioner/p": "2" } },
          source
        )
      ).rejects.toMatchObject({ status: 412 });
      expect(await db`select * from outbox`).toHaveLength(0);
      await transaction(
        db,
        { ...writer, scope: "ops", dependencies: { "Practitioner/p": "1" } },
        source
      );
    } finally {
      await db.close();
    }
  });
});

describe.skipIf(!url)("Narrative search", () => {
  test("indexed text, facets and includes agree with a physical delegated subset", async () => {
    const { db } = await fresh(),
      reference = (await fresh()).db;
    const person = {
      resourceType: "Practitioner",
      id: "scribe",
      name: [{ family: "Scribe" }],
    };
    function task(id: string, body: string) {
      return {
        resourceType: "Task",
        id,
        status: "requested",
        intent: "order",
        owner: { reference: "Practitioner/scribe" },
        text: {
          status: "generated",
          div: '<div xmlns="http://www.w3.org/1999/xhtml">' + body + "</div>",
        },
      };
    }
    const common = [
      person,
      task("a", "change request"),
      task("c", "request for change"),
    ];
    const delegated = task("b", "change request");
    const pack = (scope: string, resource: any) => stamp({ scope, resource });
    const publicReader = { actor: "reference", epoch: "1", scopes: ["public"] };
    const reader = {
      actor: "reader",
      epoch: "1",
      scopes: ["public", "ops"],
      only: ["Task/b"],
    };
    try {
      await seed(db, [
        ...common.map((r) => pack("public", r)),
        pack("ops", delegated),
        ...Array.from({ length: 100 }, (_, i) =>
          pack(i % 2 ? "ops" : "admin", task("hidden" + i, "change request"))
        ),
      ]);
      await seed(
        reference,
        [...common, delegated].reverse().map((r) => pack("public", r))
      );
      await reference
        .unsafe(await Bun.file(import.meta.dir + "/search/scan.sql").text())
        .simple();
      const base = "http://localhost/fhir";
      async function collect(
        engine: Engine,
        access: typeof publicReader,
        text: string
      ) {
        let path: string | undefined =
          "Task?" +
          new URLSearchParams({
            _text: text,
            _sort: "_id",
            _count: "1",
            _facet: "owner,status",
            _include: "Task:owner",
          });
        const pages = [];
        while (path) {
          const b: any = await engine.search(access, path);
          pages.push({ total: b.total, entries: b.entry, meta: b.meta });
          path = b.link.find((l: any) => l.relation === "next")?.url;
          expect(pages.length).toBeLessThanOrEqual(3);
        }
        return pages;
      }
      for (const [q, expected] of [
        ['"change request"', ["a", "b"]],
        ["change request", ["a", "b", "c"]],
        ["absent", []],
      ] as const) {
        const actual = await collect(new Engine(db, base), reader, q);
        const slow = await collect(
          new Engine(reference, base, undefined, "extract", "array"),
          publicReader,
          q
        );
        expect(actual).toEqual(slow);
        expect(
          actual.flatMap((p) =>
            p.entries
              .filter((e: any) => e.search.mode === "match")
              .map((e: any) => e.resource.id)
          )
        ).toEqual([...expected]);
      }
    } finally {
      await Promise.all([db.close(), reference.close()]);
    }
  });
  test("word order, entities and non-visible text", async () => {
    const { db } = await fresh();
    try {
      const items = [
        "FHIR-1 &amp; review",
        "review for FHIR-1",
        "FHIR-1 review",
      ].map((content, i) => ({
        scope: i === 2 ? "ops" : "public",
        resource: {
          resourceType: "Task",
          id: "sample" + i,
          status: "requested",
          intent: "order",
          text: {
            status: "generated",
            div:
              '<div xmlns="http://www.w3.org/1999/xhtml"><a href="http://example.org/hidden">' +
              content +
              "</a></div>",
          },
        },
      }));
      await seed(db, items);
      const engine = new Engine(db, "http://localhost/fhir");
      const count = async (term: string) =>
        (
          await engine.search(
            { actor: "public", epoch: "1", scopes: ["public"] },
            "Task?_text=" + encodeURIComponent(term)
          )
        ).total;
      expect(await count('"FHIR-1 review"')).toBe(1);
      expect(await count("FHIR-1 review")).toBe(2);
      expect(await count("hidden")).toBe(0);
    } finally {
      await db.close();
    }
  });
});

import { fullTextPages } from "../scan";
describe.skipIf(!url)("Cursor repeatability", () => {
  test("versions of included resources are pinned across a concurrent edit", async () => {
    const { db } = await fresh();
    try {
      const engine = new Engine(db, "http://localhost/fhir");
      const access = { actor: "reader", epoch: "1", scopes: ["public"] };
      const owner = {
        resourceType: "Practitioner",
        id: "s",
        name: [{ family: "Jones" }],
      };
      await seed(
        db,
        [
          owner,
          ...["a", "b"].map((id) => ({
            resourceType: "Task",
            id,
            status: "requested",
            intent: "order",
            owner: { reference: "Practitioner/s" },
            text: {
              status: "generated",
              div: '<div xmlns="http://www.w3.org/1999/xhtml">review</div>',
            },
          })),
        ].map((resource) => ({ resource, scope: "public" }))
      );
      const scan = fullTextPages(
        "Task?_text=review&_count=1&_include=Task:owner",
        (path) => engine.search(access, path)
      );
      expect((await scan.next()).value?.included[0].name[0].family).toBe(
        "Jones"
      );
      await transaction(
        db,
        { scope: "public", actor: "editor" },
        {
          resourceType: "Bundle",
          type: "transaction",
          entry: [
            {
              resource: { ...owner, name: [{ family: "New" }] },
              request: { method: "PUT", url: "Practitioner/s" },
            },
          ],
        }
      );
      expect((await scan.next()).value?.included[0].name[0].family).toBe(
        "Jones"
      );
      expect((await scan.next()).done).toBe(true);
      expect((await engine.read(access, "Practitioner/s")).name[0].family).toBe(
        "New"
      );
    } finally {
      await db.close();
    }
  });
});

import { validateResource } from "./wire";
describe.skipIf(!url)("Reader HTTP contract", () => {
  test("R4 metadata, POST search and scoped history continuation", async () => {
    const { db } = await fresh();
    try {
      await seed(db, records);
      const base = "http://localhost/fhir";
      const engine = new Engine(db, base);
      const access = { actor: "test", epoch: "1", scopes: ["public"] };
      const get = async (path: string, options?: RequestInit) => {
        const response = await engine.handle(
          new Request(new URL(path, base + "/"), options),
          access
        );
        expect(response.status).toBe(200);
        return (await response.json()) as any;
      };
      const cs = await get("metadata");
      validateResource(cs);
      expect(cs.fhirVersion).toBe("4.0.1");
      const result = await get("Task/_search", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "_summary=count",
      });
      expect(result.total).toBe(
        records.filter(
          (r) => r.scope === "public" && r.resource.resourceType === "Task"
        ).length
      );
      const keys = records
        .filter((r) => r.scope === "public")
        .map((r) => r.resource.resourceType + "/" + r.resource.id)
        .sort();
      const seen: string[] = [];
      let next = "_history?_count=2&_since=2000-01-01T00:00:00Z";
      while (next) {
        const page = await get(next);
        expect(page.total).toBe(keys.length);
        for (const e of page.entry) {
          expect(e.response.location).toBe(e.request.url + "/_history/1");
          seen.push(e.request.url);
        }
        next = page.link.find((l: any) => l.relation === "next")?.url;
        expect(seen.length).toBeLessThanOrEqual(keys.length);
      }
      expect(seen.sort()).toEqual(keys);
      expect((await get("Task/_history")).total).toBe(result.total);
      expect(
        (
          await engine.handle(
            new Request(base + "/Task/review/_history"),
            access
          )
        ).status
      ).toBe(404);
    } finally {
      await db.close();
    }
  });
});

test.skipIf(!url || !process.env.ENGINE_HISTORY_SCALE)(
  "count and page over 100k visible matches across edits and hidden records",
  async () => {
    const { db } = await fresh();
    try {
      await db.begin(async (tx) => {
        await tx`insert into resource(key,kind,scope,current_version)
        select 'Practitioner/'||i, 'Practitioner', case when i%50000=0 then 'private' else 'public' end,1
        from generate_series(1,100005)i`;
        await tx`insert into revision(key,version,scope,body,recorded)
        select key,1,scope,json_build_object('resourceType',kind,'id',split_part(key,'/',2))::text,now() from resource`;
      });
      const engine = new Engine(db, "http://localhost/fhir");
      const access = { actor: "reader", epoch: "1", scopes: ["public"] };
      const count = await engine.search(
        access,
        "Practitioner?_sort=family&_count=0&_offset=10"
      );
      expect(count.total).toBe(100003);
      let page = await engine.search(access, "Practitioner?_count=1000");
      const expected = Array.from({ length: 100005 }, (_, i) => String(i + 1))
        .filter((v) => Number(v) % 50000 !== 0)
        .sort();
      await transaction(
        db,
        { actor: "fixture", scope: "public" },
        {
          resourceType: "Bundle",
          type: "transaction",
          entry: [
            {
              request: { method: "PUT", url: "Practitioner/" + expected[2048] },
              resource: {
                resourceType: "Practitioner",
                id: expected[2048],
                active: false,
              },
            },
          ],
        }
      );
      let position = 0;
      for (;;) {
        expect(page.total).toBe(expected.length);
        expect(page.entry.map((e: any) => e.resource.id)).toEqual(
          expected.slice(position, position + 1000)
        );
        expect(page.entry.some((e: any) => e.resource.active === false)).toBe(
          false
        );
        position += page.entry.length;
        const next = page.link.find((l) => l.relation === "next");
        if (!next) break;
        page = await engine.search(access, next.url);
      }
      expect(position).toBe(expected.length);
      expect(count.entry).toHaveLength(0);
      expect(
        (
          await engine.search(
            { ...access, scopes: ["public", "private"] },
            "Practitioner?_summary=count"
          )
        ).total
      ).toBe(100005);
      await expect(
        engine.search(access, "Practitioner?_sort=imaginary&_count=0")
      ).rejects.toThrow();
    } finally {
      await db.close();
    }
  },
  60000
);

test.skipIf(!url || !process.env.ENGINE_HISTORY_SCALE)(
  "facet counts above the snapshot limit stay in PostgreSQL",
  async () => {
    const { db } = await fresh();
    try {
      await db.begin(async (tx) => {
        await tx`select set_config('engine.slot', active::text,true) from index_state`;
        await tx`insert into resource(key,kind,scope,current_version)
          select 'Task/'||i,'Task',case when i%50000=0 then 'private' else 'public' end,1
          from generate_series(1,100005)i`;
        await tx`insert into revision(key,version,scope,body,recorded)
          select key,1,scope,json_build_object('resourceType',kind,'id',split_part(key,'/',2),
            'status','requested','intent','order')::text,now() from resource`;
        await tx`insert into term(key,scope,ordinal,code,value)
          select key,scope,0,'status','requested' from resource`;
      });
      await db`analyze`;
      const engine = new Engine(db, "http://localhost/fhir");
      const actor = { actor: "reader", scopes: ["public"], epoch: "1" };
      const query = "Task?_facet=status,owner&_summary=count";
      const result = await engine.search(actor, query);
      expect(result.total).toBe(100003);
      expect(result.entry).toEqual([]);
      expect(result.link).toHaveLength(1);
      expect(
        result.meta!.extension.map((b: any) => b.extension.at(-1).valueInteger)
      ).toEqual([100003, 100003]);
      const none = await engine.search(actor, query + "&status=completed");
      expect(none.total).toBe(0);
      expect(none.meta).toBeUndefined();
    } finally {
      await db.close();
    }
  },
  60000
);
