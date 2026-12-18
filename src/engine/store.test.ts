import { parseResource, serializeResource, validateResource } from "./wire";
import { ScopedService } from "./service";
import visibility from "./oracle/visibility.json";
import { SQL } from "bun";
import { test, describe, beforeAll, afterAll, expect } from "bun:test";
import { Engine, initialize, seed, type Access } from "./store";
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
test.skipIf(!url)("HTTP search waits outside the pool, skips abandoned work and resolves access on admission", async () => {
  const {db} = await fresh();
  const release = Promise.withResolvers<void>();
  try {
    const base = "http://localhost/fhir";
    const reader = new Engine(db, base);
    const other = new Engine(db, base);
    const grant = {actor:"viewer",epoch:"1",scopes:["public"]};
    await seed(db, [{scope:"ops",resource:{resourceType:"Task",id:"secret",status:"requested",intent:"order"}}]);
    const started = Promise.withResolvers<void>();
    let active = 0;
    const blockers = [1,2].map(() => reader.handle(new Request(base+"/Task?_summary=count"), async () => {
      if (++active === 2) started.resolve();
      await release.promise;
      return grant;
    }));
    await started.promise;
    let checks = 0;
    let allowed = true;
    const resolve = async () => {
      checks++;
      return allowed ? {...grant,scopes:["public","ops"]} : grant;
    };
    const ctrl = new AbortController();
    const abandoned = other.handle(new Request(base+"/Task?_sort=_id",{signal:ctrl.signal}),resolve);
    const queued = other.handle(new Request(base+"/Task/_search",{
      method:"POST",body:new URLSearchParams({_summary:"count",_facet:"status"}),
    }),resolve);
    const lookup = await other.handle(new Request(base+"/Task?_id=secret"),grant);
    expect(lookup.status).toBe(200);
    expect((await lookup.json()).total).toBe(0);
    expect(checks).toBe(0);
    ctrl.abort();
    expect((await abandoned).status).toBe(503);
    allowed = false;
    release.resolve();
    const result = await queued;
    expect(result.status).toBe(200);
    expect((await result.json()).total).toBe(0);
    expect(checks).toBe(1);
    for (const response of await Promise.all(blockers)) expect(response.status).toBe(200);
  } finally {
    release.resolve();
    await db.close();
  }
});

test.skipIf(!url)("HTTP search preserves opaque FHIR values and matches projected and paged reads", async () => {
  const {db} = await fresh();
  try {
    const base = "http://localhost/fhir";
    const engine = new Engine(db,base);
    const access = {actor:"one",epoch:"1",scopes:["public"]};
    await seed(db,["first","hidden","last"].map(id => ({
      scope:id==="hidden" ? "private" : "public",
      resource:parseResource(JSON.stringify({
        resourceType:"Basic",id, code:{text:'braces }, "entry": [{"resource": {} and 🩺'},
        extension:[{url:"urn:decimal",valueDecimal:3.14}],
      }).replace("3.14","3.1400")),
    })));
    await seed(db,[{
      scope:"public", resource:{resourceType:"Basic", id:"alpha", code:{text:"plain 🩺"},
        extension:[{url:"urn:integer",valueInteger:42}]},
    }]);
    for (const path of ["Basic?_sort=_id","Basic?_sort=_id&_elements=code",
      "Basic?_sort=_id&_elements=extension", "Basic?_id=alpha&_elements=extension,code","Basic?_count=1&_sort=_id&_maxresults=1&_total=accurate","Basic?_id=hidden"]) {
      const response = await engine.handle(new Request(base+"/"+path),access);
      expect(response.status).toBe(200);
      const text = await response.text();
      const expected = await engine.search(access,path);
      const wire = expected.entry.length ? expected : (({entry:_,...header}) => header)(expected);
      expect(text).toBe(serializeResource(wire));
      validateResource(JSON.parse(text));
      expect(text).not.toContain("Basic/hidden");
      if (path==="Basic?_sort=_id" || path==="Basic?_sort=_id&_elements=extension") expect(text).toContain("3.1400");
    }
    const first = await engine.handle(new Request(base+"/Basic?_id=first,last&_count=1&_sort=_id"),access);
    const next = new Request((await first.json() as any).link[1].url);
    expect((await engine.handle(next,{...access,actor:"two"})).status).toBe(410);
    expect(await (await engine.handle(next,access)).text()).toContain("Basic/last");
  } finally { await db.close(); }
});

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

import { decisionFixtures, commitDecision } from "./decisions";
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
  test("incoming edges include nested extensions, but not old revisions or pinned targets", async () => {
    const { db } = await fresh();
    try {
      const writer = { scope: "public", actor: "fixture" };
      const submit = (...entry: any[]) =>
        transaction(db, writer, { resourceType: "Bundle", type: "transaction", entry });
      const put = (id: string, ref?: string) => ({
        request: { method: "PUT", url: "Practitioner/" + id },
        resource: {
          resourceType: "Practitioner", id,
          ...(ref ? { extension: [{ url: "urn:outer", extension: [
            { url: "urn:inner", valueReference: { reference: ref } },
          ] }] } : {}),
        },
      });
      const drop = (id: string) => ({ request: { method: "DELETE", url: "Practitioner/" + id } });
      await submit(put("a"), put("b"), put("c", "Practitioner/b"));
      await expect(submit(drop("a"), drop("b"))).rejects.toMatchObject({ status: 409 });
      await submit(put("c", "Practitioner/b/_history/1"));
      await submit(drop("a"), drop("b"));
      const [result] = await db`select count(*)::int as total from resource where deleted`;
      expect(result.total).toBe(2);
    } finally {
      await db.close();
    }
  });
  test("Security #5: ephemeral user:* and cross-scope references do not block deleting public resources or leak 409", async () => {
    const { db } = await fresh();
    try {
      await seed(db, [
        { scope: "public", resource: { resourceType: "Appointment", id: "pub-session", status: "booked", participant: [{ status: "accepted" }] } },
        { scope: "public", resource: { resourceType: "Practitioner", id: "pub-doc" } },
        { scope: "user:alice", resource: { resourceType: "List", id: "my-agenda-1", status: "current", mode: "working", entry: [{ item: { reference: "Appointment/pub-session" } }] } },
        { scope: "ops", resource: { resourceType: "Task", id: "secret-task", status: "requested", intent: "order", owner: { reference: "Practitioner/pub-doc" } } },
        { scope: "ops", resource: { resourceType: "Task", id: "ops-target", status: "requested", intent: "order" } },
        { scope: "ops", resource: { resourceType: "Communication", id: "ops-comment", status: "completed", partOf: [{ reference: "Task/ops-target" }] } },
      ]);
      // Personal user:alice bookmark must not block deleting public Appointment/pub-session
      await transaction(db, { scope: "public", actor: "admin" }, {
        resourceType: "Bundle", type: "transaction",
        entry: [{ request: { method: "DELETE", url: "Appointment/pub-session" } }],
      });
      // Restricted ops reference must not leak existence via 409 when deleting public Practitioner/pub-doc
      await transaction(db, { scope: "public", actor: "admin" }, {
        resourceType: "Bundle", type: "transaction",
        entry: [{ request: { method: "DELETE", url: "Practitioner/pub-doc" } }],
      });
      // Same-scope reference in ops MUST still block deleting Task/ops-target with 409
      await expect(
        transaction(db, { scope: "ops", actor: "admin" }, {
          resourceType: "Bundle", type: "transaction",
          entry: [{ request: { method: "DELETE", url: "Task/ops-target" } }],
        })
      ).rejects.toMatchObject({ status: 409 });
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

test.skipIf(!url)("string search folds case and combining accents across terms, listings and _filter while keeping :exact strict and respecting RLS", async () => {
  const { db } = await fresh();
  try {
    const engine = new Engine(db, "http://localhost/fhir");
    const grant = { actor: "viewer", epoch: "1", scopes: ["public"] };
    await seed(db, [
      { scope: "public", resource: { resourceType: "Practitioner", id: "acc-p0", active: true, name: [{ family: "García" }] } },
      { scope: "public", resource: { resourceType: "Practitioner", id: "acc-p1", active: true, name: [{ family: "Garcia" }] } },
      { scope: "public", resource: { resourceType: "Practitioner", id: "acc-p2", active: true, name: [{ family: "GARCIA" }] } },
      { scope: "private", resource: { resourceType: "Practitioner", id: "acc-p3", active: true, name: [{ family: "García" }] } },
      { scope: "public", resource: { resourceType: "Practitioner", id: "acc-p4", active: true, name: [{ family: "Wong" }] } },
      {
        scope: "public",
        resource: {
          resourceType: "Composition",
          id: "acc-comp1",
          status: "final",
          type: { coding: [{ code: "note" }] },
          date: "2026-06-01T00:00:00Z",
          author: [{ display: "A" }],
          title: "Éclair Design Notes",
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "Task",
          id: "acc-task1",
          status: "requested",
          intent: "order",
          lastModified: "2026-06-01T00:00:00Z",
          description: "Café résumé review",
        },
      },
    ]);
    const idsOf = async (path: string) =>
      (await engine.search(grant, path)).entry.map((e: any) => e.resource.id).sort();

    expect(await idsOf("Practitioner?family=Garcia")).toEqual(["acc-p0", "acc-p1", "acc-p2"]);
    expect(await idsOf("Practitioner?family=%CC%81")).toEqual([]);
    expect(await idsOf("Practitioner?family:contains=%CC%81")).toEqual([]);
    expect(await idsOf("Practitioner?family=" + encodeURIComponent("García"))).toEqual(["acc-p0", "acc-p1", "acc-p2"]);
    expect(await idsOf("Practitioner?family:contains=cia")).toEqual(["acc-p0", "acc-p1", "acc-p2"]);
    expect(await idsOf("Practitioner?family:contains=" + encodeURIComponent("cía"))).toEqual(["acc-p0", "acc-p1", "acc-p2"]);
    expect(await idsOf("Practitioner?family:exact=Garcia")).toEqual(["acc-p1"]);
    expect(await idsOf("Practitioner?family:exact=" + encodeURIComponent("García"))).toEqual(["acc-p0"]);
    expect(await idsOf("Practitioner?_filter=" + encodeURIComponent('family eq "Garcia"'))).toEqual(["acc-p0", "acc-p1", "acc-p2"]);
    expect(await idsOf("Practitioner?_filter=" + encodeURIComponent('family ew "cia"'))).toEqual(["acc-p0", "acc-p1", "acc-p2"]);

    expect(await idsOf("Composition?title=Eclair")).toEqual(["acc-comp1"]);
    expect(await idsOf("Composition?title:contains=eclair")).toEqual(["acc-comp1"]);
    expect(await idsOf("Composition?title:contains=eclair&_sort=-date,_id&_count=5&_maxresults=5&_total=none")).toEqual(["acc-comp1"]);
    expect(await idsOf("Composition?title:exact=Eclair Design Notes")).toEqual([]);
    expect(await idsOf("Composition?title:exact=" + encodeURIComponent("Éclair Design Notes"))).toEqual(["acc-comp1"]);

    const union = "Task/$or?" + new URLSearchParams([
      ["branch", "Task?summary:contains=café"],
      ["branch", "Task?summary:contains=unrelated"],
    ]);
    expect(await idsOf(union)).toEqual(["acc-task1"]);
    expect(await idsOf(union + "&_summary=false")).toEqual(["acc-task1"]);
    expect(await idsOf("Task?summary=cafe")).toEqual(["acc-task1"]);
    expect(await idsOf("Task?summary:contains=resume")).toEqual(["acc-task1"]);
    expect(await idsOf("Task?summary:contains=resume&_summary=false")).toEqual(["acc-task1"]);
    expect(await idsOf("Task?summary:contains=cafe&_sort=-modified,_id&_count=5&_maxresults=5&_total=none")).toEqual(["acc-task1"]);
    expect(await idsOf("Task?_filter=" + encodeURIComponent('summary co "resume"'))).toEqual(["acc-task1"]);
    expect(await idsOf("Task?_filter=" + encodeURIComponent('summary sw "cafe"'))).toEqual(["acc-task1"]);
    expect(await idsOf("Task?summary:exact=" + encodeURIComponent("Cafe resume review"))).toEqual([]);
    expect(await idsOf("Task?summary:exact=" + encodeURIComponent("Café résumé review"))).toEqual(["acc-task1"]);
    await seed(db, ["Cafe zebra", "Cafe\u0301 alpha"].map((description, i) => ({
      scope: "public",
      resource: { resourceType: "Task", id: "sort-" + i, status: "requested", intent: "order", description },
    })));
    for (const suffix of ["", "&_summary=false"]) {
      const result = await engine.search(grant, "Task?summary=cafe&_sort=summary,_id" + suffix);
      expect(result.entry.map(e => e.resource.id)).toEqual(["sort-1", "acc-task1", "sort-0"]);
    }
  } finally {
    await db.close();
  }
});

test.skipIf(!url)("HTTP form media types, Accept/_format negotiation and OperationOutcome issue codes", async () => {
  const { db } = await fresh();
  try {
    await seed(db, [
      {
        scope: "public",
        resource: {
          resourceType: "Task",
          id: "t1",
          status: "requested",
          intent: "order",
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "Task",
          id: "t2",
          status: "requested",
          intent: "order",
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "Binary",
          id: "bin1",
          contentType: "text/plain",
          data: Buffer.from("hello").toString("base64"),
        },
      },
    ]);
    const base = "http://localhost/fhir";
    const engine = new Engine(db, base);
    const service = new ScopedService(db, base, "slice3-pepper");
    const access = { actor: "reader", epoch: "1", scopes: ["public"] };

    // Case-insensitive & OWS-tolerant form Content-Type on POST _search
    for (const ct of [
      "application/x-www-form-urlencoded",
      "Application/X-WWW-Form-Urlencoded; charset=utf-8",
      "application/x-www-form-urlencoded ; charset=utf-8",
      "  application/x-www-form-urlencoded ",
    ]) {
      const res = await engine.handle(
        new Request(base + "/Task/_search", {
          method: "POST",
          headers: { "content-type": ct },
          body: "status=requested",
        }),
        access
      );
      expect(res.status, ct).toBe(200);
      expect((await res.json()).total).toBe(2);
    }

    // RFC 9110 §12.5.1 specificity: explicit q=0 overrides wildcards
    for (const badAccept of [
      "application/fhir+json;q=0",
      "application/fhir+json;q=0, */*",
      "application/fhir+json;q=0, application/*",
      "application/fhir+json;fhirVersion=4.0;q=0, */*",
      "application/fhir+json;q=0, application/json",
      "application/*;q=0, */*",
      "*/*;q=0",
    ]) {
      const r = await engine.handle(
        new Request(base + "/Task?status=requested", {
          headers: { accept: badAccept },
        }),
        access
      );
      expect(r.status, badAccept).toBe(406);
    }
    for (const goodAccept of [
      "application/json;q=0, */*",
      "application/fhir+xml, */*;q=0.5",
      "application/json",
      "application/fhir+json;fhirVersion=4.0",
    ]) {
      const r = await engine.handle(
        new Request(base + "/Task?status=requested", {
          headers: { accept: goodAccept },
        }),
        access
      );
      expect(r.status, goodAccept).toBe(200);
    }

    // Accept negotiation: XML-only -> 406, q=0 -> 406, mixed/JSON/*/* -> 200
    for (const [label, call] of [
      ["Engine", (req: Request) => engine.handle(req, access)],
      ["ScopedService", (req: Request) => service.handle(req)],
    ] as const) {
      const xml = await call(
        new Request(base + "/Task?status=requested", {
          headers: { accept: "application/fhir+xml" },
        })
      );
      expect(xml.status, label).toBe(406);
      const xmlBody = await xml.json();
      expect(xmlBody.issue[0].code).toBe("not-supported");
      validateResource(xmlBody);

      const metaXml = await call(
        new Request(base + "/metadata", {
          headers: { accept: "application/fhir+xml" },
        })
      );
      expect(metaXml.status, label).toBe(406);

      const q0 = await call(
        new Request(base + "/Task", {
          headers: { accept: "application/fhir+json;q=0" },
        })
      );
      expect(q0.status, label).toBe(406);

      const mixed = await call(
        new Request(base + "/Task?status=requested", {
          headers: { accept: "application/fhir+xml, application/fhir+json;q=0.5" },
        })
      );
      expect(mixed.status, label).toBe(200);

      // _format=json overrides Accept: application/fhir+xml and survives self/next links
      // across GET search, POST _search, and _history (keeping _format outside cursors)
      const xmlHeaders = { accept: "application/fhir+xml" };
      const fmtOverride = await call(
        new Request(base + "/Task?status=requested&_sort=_id&_count=1&_format=json", {
          headers: xmlHeaders,
        })
      );
      expect(fmtOverride.status, label).toBe(200);
      const page1 = await fmtOverride.json();
      expect(page1.total).toBe(2);
      expect(page1.entry[0].resource.id).toBe("t1");
      const self1 = page1.link.find((l: any) => l.relation === "self")!.url;
      const next1 = page1.link.find((l: any) => l.relation === "next")!.url;
      expect(new URL(self1).searchParams.get("_format")).toBe("json");
      expect(new URL(next1).searchParams.get("_format")).toBe("json");
      const selfRes = await call(new Request(self1, { headers: xmlHeaders }));
      expect(selfRes.status, label + " self").toBe(200);
      const nextRes = await call(new Request(next1, { headers: xmlHeaders }));
      expect(nextRes.status, label + " next").toBe(200);
      const page2 = await nextRes.json();
      expect(page2.entry[0].resource.id).toBe("t2");
      expect(new URL(page2.link[0].url).searchParams.get("_format")).toBe("json");

      // Form POST _search with _format=json + XML Accept follows self & next
      const postFmt = await call(
        new Request(base + "/Task/_search", {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            accept: "application/fhir+xml",
          },
          body: "status=requested&_sort=_id&_count=1&_format=json",
        })
      );
      expect(postFmt.status, label + " post _format").toBe(200);
      const postP1 = await postFmt.json();
      const postNext = postP1.link.find((l: any) => l.relation === "next")!.url;
      expect(new URL(postNext).searchParams.get("_format")).toBe("json");
      const postP2Res = await call(new Request(postNext, { headers: xmlHeaders }));
      expect(postP2Res.status, label + " post next").toBe(200);
      expect((await postP2Res.json()).entry[0].resource.id).toBe("t2");

      // History pagination with _format=json + XML Accept follows self & next
      const hist1Res = await call(
        new Request(base + "/Task/_history?_count=1&_format=json", {
          headers: xmlHeaders,
        })
      );
      expect(hist1Res.status, label + " hist1").toBe(200);
      const hist1 = await hist1Res.json();
      const histNext = hist1.link.find((l: any) => l.relation === "next")!.url;
      expect(new URL(histNext).searchParams.get("_format")).toBe("json");
      const hist2Res = await call(new Request(histNext, { headers: xmlHeaders }));
      expect(hist2Res.status, label + " hist2").toBe(200);
      expect((await hist2Res.json()).entry).toHaveLength(1);

      const fmtXml = await call(new Request(base + "/Task?_format=xml"));
      expect(fmtXml.status, label).toBe(406);

      // OperationOutcome issue.code reflects HTTP error semantics
      const nf = await call(new Request(base + "/Task/missing-id"));
      expect(nf.status, label).toBe(404);
      expect((await nf.json()).issue[0].code).toBe("not-found");

      const badMethod = await call(
        new Request(base + "/Task/t1", { method: "DELETE" })
      );
      expect(badMethod.status, label).toBe(405);
      expect((await badMethod.json()).issue[0].code).toBe("not-supported");

      const badCt = await call(
        new Request(base + "/Task/_search", {
          method: "POST",
          headers: { "content-type": "text/plain" },
          body: "status=requested",
        })
      );
      expect(badCt.status, label).toBe(415);
      expect((await badCt.json()).issue[0].code).toBe("not-supported");

      const gone = await call(new Request(base + "/Task?_cursor=invalid"));
      expect(gone.status, label).toBe(410);
      expect((await gone.json()).issue[0].code).toBe("deleted");
    }

    // Binary native download still works with non-JSON Accept and q=0 JSON;
    // _format=json and positive JSON Accept return FHIR JSON Binary
    const binRaw = await engine.handle(
      new Request(base + "/Binary/bin1", { headers: { accept: "text/plain" } }),
      access
    );
    expect(binRaw.status).toBe(200);
    expect(await binRaw.text()).toBe("hello");

    const binQ0 = await engine.handle(
      new Request(base + "/Binary/bin1", {
        headers: { accept: "application/fhir+json;q=0, text/plain" },
      }),
      access
    );
    expect(binQ0.status).toBe(200);
    expect(await binQ0.text()).toBe("hello");

    for (const hdr of ["text/plain", "application/fhir+xml", "application/fhir+json"]) {
      const binJson = await engine.handle(
        new Request(base + "/Binary/bin1?_format=json", {
          headers: { accept: hdr },
        }),
        access
      );
      expect(binJson.status, "Binary _format=json " + hdr).toBe(200);
      expect((await binJson.json()).resourceType).toBe("Binary");
    }

    const binAcceptJson = await engine.handle(
      new Request(base + "/Binary/bin1", {
        headers: { accept: "application/fhir+json" },
      }),
      access
    );
    expect(binAcceptJson.status).toBe(200);
    expect((await binAcceptJson.json()).resourceType).toBe("Binary");
  } finally {
    await db.close();
  }
});

test.skipIf(!url)("unqualified and qualified _elements retain mandatory/choice fields, referenced contained targets and standard SUBSETTED tag", async () => {
  const { db } = await fresh();
  try {
    const subsettedSystem = "http://terminology.hl7.org/CodeSystem/v3-ObservationValue";
    await seed(db, [
      {
        scope: "public",
        resource: {
          resourceType: "Observation",
          id: "obs-1",
          status: "final",
          code: { coding: [{ system: "http://loinc.org", code: "29463-7" }] },
          valueQuantity: { value: 72.5, unit: "kg" },
          note: [{ text: "unrequested" }],
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "Composition",
          id: "comp-contained",
          meta: {
            tag: [{ system: "http://example.org/custom", code: "SUBSETTED" }],
          },
          status: "final",
          type: { coding: [{ system: "http://loinc.org", code: "11503-0" }] },
          date: "2026-03-15T09:00:00Z",
          author: [{ reference: "#p" }],
          title: "Contained Author Page",
          contained: [
            {
              resourceType: "Practitioner",
              id: "p",
              name: [{ family: "ContainedDoc" }],
            },
            {
              resourceType: "Organization",
              id: "unrelated",
              name: "Should Not Leak",
            },
          ],
          extension: [{ url: "http://example.org/ext", valueString: "restricted-ext" }],
          section: [
            {
              title: "Hidden section",
              entry: [{ reference: "#unrelated" }],
            },
          ],
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "Patient",
          id: "pat-mod",
          active: false,
          name: [{ family: "ModTest" }],
          gender: "unknown",
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "Practitioner",
          id: "p-ext",
          active: true,
          name: [{ family: "External" }],
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "Task",
          id: "task-inc",
          status: "requested",
          intent: "order",
          description: "Check include preservation",
          owner: { reference: "Practitioner/p-ext" },
        },
      },
    ]);
    const base = "http://localhost/fhir";
    const engine = new Engine(db, base);
    const access = { actor: "reader", epoch: "1", scopes: ["public"] };

    // 1. Unqualified choice [x] and mandatory fields on Observation
    const obsRes = await engine.handle(new Request(base + "/Observation?_elements=value"), access);
    expect(obsRes.status).toBe(200);
    const obsBundle = await obsRes.json();
    validateResource(obsBundle);
    const obs = obsBundle.entry[0].resource;
    expect(obs.valueQuantity).toEqual({ value: 72.5, unit: "kg" });
    expect(obs.status).toBe("final");
    expect(obs.code).toBeDefined();
    expect(obs.note).toBeUndefined();
    expect(obs.meta.tag).toContainEqual({ system: subsettedSystem, code: "SUBSETTED" });

    // 2. Composition with mandatory author -> #p through composition_header path:
    // keeps #p, excludes #unrelated, excludes section/extension, adds standard SUBSETTED despite custom tag
    for (const q of ["_elements=title", "_elements=Composition.title"]) {
      const compRes = await engine.handle(
        new Request(base + "/Composition?_id=comp-contained&" + q),
        access
      );
      expect(compRes.status).toBe(200);
      const compBundle = await compRes.json();
      validateResource(compBundle);
      const comp = compBundle.entry[0].resource;
      expect(comp.title).toBe("Contained Author Page");
      expect(comp.status).toBe("final");
      expect(comp.author).toEqual([{ reference: "#p" }]);
      expect(comp.contained.map((c: any) => c.id)).toEqual(["p"]);
      expect(comp.extension).toBeUndefined();
      expect(comp.section).toBeUndefined();
      expect(
        comp.meta.tag.some((t: any) => t.system === subsettedSystem && t.code === "SUBSETTED")
      ).toBe(true);
      expect(
        comp.meta.tag.some((t: any) => t.system === "http://example.org/custom" && t.code === "SUBSETTED")
      ).toBe(true);
    }

    // 3. Unqualified _elements preserves whole includes; qualified projects includes too
    const unqInc = await (
      await engine.handle(
        new Request(base + "/Task?_id=task-inc&_elements=description&_include=Task:owner"),
        access
      )
    ).json();
    validateResource(unqInc);
    expect(unqInc.entry[0].resource.status).toBe("requested");
    expect(unqInc.entry[0].resource.intent).toBe("order");
    expect(unqInc.entry[1].resource.name).toEqual([{ family: "External" }]);
    expect(unqInc.entry[1].resource.meta?.tag).toBeUndefined();

    const qualInc = await (
      await engine.handle(
        new Request(base + "/Task?_id=task-inc&_elements=Task.description&_include=Task:owner"),
        access
      )
    ).json();
    validateResource(qualInc);
    expect(qualInc.entry[1].resource.name).toBeUndefined();
    expect(qualInc.entry[1].resource.id).toBe("p-ext");
    expect(
      qualInc.entry[1].resource.meta.tag.some(
        (t: any) => t.system === subsettedSystem && t.code === "SUBSETTED"
      )
    ).toBe(true);

    // 4. Unqualified _elements retains R4 modifier elements (Patient.active)
    const patRes = await engine.handle(
      new Request(base + "/Patient?_id=pat-mod&_elements=name"),
      access
    );
    expect(patRes.status).toBe(200);
    const patBundle = await patRes.json();
    validateResource(patBundle);
    expect(patBundle.entry[0].resource.active).toBe(false);
    expect(patBundle.entry[0].resource.name).toEqual([{ family: "ModTest" }]);
    expect(patBundle.entry[0].resource.gender).toBeUndefined();
  } finally {
    await db.close();
  }
});

test.skipIf(!url)("HTTP search, count, history and batch omit empty Bundle.entry while preserving internal arrays", async () => {
  const { db } = await fresh();
  try {
    await seed(db, [
      {
        scope: "public",
        resource: {
          resourceType: "Task",
          id: "t1",
          status: "requested",
          intent: "order",
        },
      },
    ]);
    const base = "http://localhost/fhir";
    const engine = new Engine(db, base);
    const service = new ScopedService(db, base, "slice1-pepper");
    const access = { actor: "reader", epoch: "1", scopes: ["public"] };

    // Internal methods retain empty arrays for existing JS callers.
    expect((await engine.search(access, "Task?status=completed")).entry).toEqual([]);
    expect((await engine.search(access, "Task?_count=0")).entry).toEqual([]);
    expect((await engine.history(access, "Patient/_history")).entry).toEqual([]);

    // HTTP wire responses omit Bundle.entry when empty and pass R4 validation.
    const paths = [
      "Task?status=completed",
      "Task?_count=0",
      "Task?_summary=count",
      "Task/$or?branch=" + encodeURIComponent("Task?status=completed"),
      "Patient/_history",
    ];
    for (const [label, call] of [
      ["Engine", (req: Request) => engine.handle(req, access)],
      ["ScopedService", (req: Request) => service.handle(req)],
    ] as const) {
      for (const path of paths) {
        const res = await call(new Request(base + "/" + path));
        expect(res.status, `${label} ${path}`).toBe(200);
        const body = await res.json();
        expect(Object.hasOwn(body, "entry"), `${label} ${path} omits entry`).toBe(false);
        expect(body.link?.[0]?.relation).toBe("self");
        validateResource(body);
        if (path.includes("_count=0") || path.includes("_summary=count"))
          expect(body.total).toBe(1);
        else expect(body.total).toBe(0);
      }

      // POST _search empty result
      const postRes = await call(
        new Request(base + "/Task/_search", {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: "status=completed",
        })
      );
      expect(postRes.status).toBe(200);
      const postBody = await postRes.json();
      expect(Object.hasOwn(postBody, "entry")).toBe(false);
      validateResource(postBody);

      // Batch containing empty search, _count=0 and _summary=count
      const batchRes = await call(
        new Request(base, {
          method: "POST",
          headers: { "content-type": "application/fhir+json" },
          body: JSON.stringify({
            resourceType: "Bundle",
            type: "batch",
            entry: [
              { request: { method: "GET", url: "Task?status=completed" } },
              { request: { method: "GET", url: "Task?_count=0" } },
              { request: { method: "GET", url: "Task?_summary=count" } },
            ],
          }),
        })
      );
      expect(batchRes.status).toBe(200);
      const batchBody = await batchRes.json();
      validateResource(batchBody);
      for (const item of batchBody.entry) {
        expect(item.response.status).toBe("200 OK");
        expect(Object.hasOwn(item.resource, "entry")).toBe(false);
        validateResource(item.resource);
      }
      expect(batchBody.entry[0].resource.total).toBe(0);
      expect(batchBody.entry[1].resource.total).toBe(1);
      expect(batchBody.entry[2].resource.total).toBe(1);
    }
  } finally {
    await db.close();
  }
});

test.skipIf(!url)("R4-004 ignores empty ordinary parameters on GET and form POST and omits them from self links", async () => {
  const { db } = await fresh();
  const base = "http://localhost/fhir";
  const engine = new Engine(db, base);
  const access: Access = { actor: "reader", scopes: ["public"], epoch: "1" };
  try {
    await seed(db, [
      { scope: "public", resource: { resourceType: "Practitioner", id: "p1", active: true, name: [{ family: "Garcia" }] } },
      { scope: "public", resource: { resourceType: "Practitioner", id: "p2", active: false, name: [{ family: "Wong" }] } },
      { scope: "private", resource: { resourceType: "Practitioner", id: "p3", active: true, name: [{ family: "Garcia" }] } },
    ]);

    const get = async (query: string) => {
      const res = await engine.handle(new Request(base + "/Practitioner" + query), access);
      return { status: res.status, body: (await res.json()) as any };
    };
    const post = async (body: string, urlQuery = "") => {
      const res = await engine.handle(
        new Request(base + "/Practitioner/_search" + urlQuery, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body,
        }),
        access
      );
      return { status: res.status, body: (await res.json()) as any };
    };

    const cases: { getQ: string; postBody: string; postQ?: string; ids: string[]; self: string }[] = [
      {
        getQ: "?family=&_sort=_id",
        postBody: "family=&_sort=_id",
        ids: ["p1", "p2"],
        self: base + "/Practitioner?_sort=_id",
      },
      {
        getQ: "?family=",
        postBody: "family=",
        ids: ["p1", "p2"],
        self: base + "/Practitioner",
      },
      {
        getQ: "?family=&family=&_sort=_id",
        postBody: "family=&family=&_sort=_id",
        ids: ["p1", "p2"],
        self: base + "/Practitioner?_sort=_id",
      },
      {
        getQ: "?family=&family=Garcia&_sort=_id",
        postBody: "family=&family=Garcia&_sort=_id",
        ids: ["p1"],
        self: base + "/Practitioner?family=Garcia&_sort=_id",
      },
      {
        getQ: "?family=Garcia&family=&_sort=_id",
        postBody: "family=Garcia&_sort=_id",
        postQ: "?family=",
        ids: ["p1"],
        self: base + "/Practitioner?family=Garcia&_sort=_id",
      },
      {
        getQ: "?family=Garcia&family=&_sort=_id",
        postBody: "family=&_sort=_id",
        postQ: "?family=Garcia",
        ids: ["p1"],
        self: base + "/Practitioner?family=Garcia&_sort=_id",
      },
      {
        getQ: "?family=&_summary=count&_format=json",
        postBody: "family=&_summary=count&_format=json",
        ids: [],
        self: base + "/Practitioner?_summary=count&_format=json",
      },
    ];

    for (const c of cases) {
      for (const res of [await get(c.getQ), await post(c.postBody, c.postQ ?? "")]) {
        expect(res.status, c.getQ).toBe(200);
        const found = (res.body.entry ?? []).map((e: any) => e.resource.id).sort();
        expect(found, c.getQ).toEqual(c.ids);
        expect(res.body.total, c.getQ).toBe(c.getQ.includes("_summary=count") ? 2 : c.ids.length);
        expect(res.body.link.find((l: any) => l.relation === "self")?.url, c.getQ).toBe(c.self);
      }
    }

    const first = await post("family=&_count=1&_sort=_id");
    expect(first.body.total).toBe(2);
    expect(first.body.entry[0].resource.id).toBe("p1");
    const next = first.body.link.find((l: any) => l.relation === "next").url;
    const page = await engine.handle(new Request(next), access);
    expect(page.status).toBe(200);
    const last: any = await page.json();
    expect(last.entry.map((e: any) => e.resource.id)).toEqual(["p2"]);
    expect(last.link.some((l: any) => l.relation === "next")).toBe(false);
    expect((await post("family=&_filter=family+eq+%22%22")).status).toBe(400);

    // Valid empty chain/modifier/text parameters are ignored; invalid or malformed nonempty values still return 400.
    const okEmpty = await engine.handle(
      new Request(base + "/Task?status=&status:not=&summary:contains=&owner.family=&_has:Communication:part-of:sender=&_text="),
      access
    );
    expect(okEmpty.status).toBe(200);
    expect(((await okEmpty.json()) as any).link[0].url).toBe(base + "/Task");

    for (const bad of [
      "/Practitioner?bogus=",
      "/Practitioner?family:bogus=",
      "/Practitioner?_count=",
      "/Practitioner?_sort=",
      "/Practitioner?_filter=",
      "/Practitioner?family=a,,b",
      "/Practitioner?identifier=|",
      "/Practitioner?identifier=,",
      "/Task?_text=%20",
      "/Binary?_text=",
    ]) {
      const res = await engine.handle(new Request(base + bad), access);
      expect(res.status, bad).toBe(400);
    }

    // R4-005 HTTP checks: bare boolean tokens match; empty or supplied system pipes return 400 on GET and POST.
    for (const okPath of [
      "/Practitioner?active=true",
      "/Practitioner?active:not=false",
      "/Practitioner?_filter=active%20eq%20true",
    ]) {
      const res = await engine.handle(new Request(base + okPath), access);
      expect(res.status, okPath).toBe(200);
      expect(((await res.json()) as any).entry.map((e: any) => e.resource.id)).toEqual(["p1"]);
    }
    for (const badPath of [
      "/Practitioner?active=urn:example|true",
      "/Practitioner?active=|true",
      "/Practitioner?active=urn:example|",
      "/Practitioner?active:not=urn:example|true",
      "/Practitioner?_filter=" + encodeURIComponent("active eq urn:example|true"),
      "/Group?actual=urn:example|true",
      "/Group?actual=|true",
      "/Composition?action-done=urn:example|true",
      "/Composition?action-done=|false",
    ]) {
      const getRes = await engine.handle(new Request(base + badPath), access);
      expect(getRes.status, "GET " + badPath).toBe(400);
      const [resourceType, q] = badPath.slice(1).split("?");
      const postRes = await engine.handle(
        new Request(`${base}/${resourceType}/_search`, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: q,
        }),
        access
      );
      expect(postRes.status, "POST " + badPath).toBe(400);
    }
  } finally {
    await db.close();
  }
});

test.skipIf(!url || !process.env.ENGINE_HISTORY_SCALE)(
  "facets above 100,000 matches agree on counts, ID scans and packed pages",
  async () => {
    const { db } = await fresh();
    try {
      const start = performance.now();
      let staged = start;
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
        staged = performance.now();
      });
      const committed = performance.now();
      await db`analyze`;
      const engine = new Engine(db, "http://localhost/fhir");
      const actor = { actor: "reader", scopes: ["public"], epoch: "1" };
      const query = "Task?_facet=status,owner&_summary=count";
      const planned = performance.now();
      const result = await engine.search(actor, query);
      const first = performance.now();
      const repeated = await engine.search(actor, query);
      const warm = performance.now();
      console.log("100005 Tasks (ms)", {
        stage: Math.round(staged - start),
        commit: Math.round(committed - staged),
        analyze: Math.round(planned - committed),
        firstFacet: Math.round(first - planned),
        repeatFacet: Math.round(warm - first),
      });
      expect(repeated.meta).toEqual(result.meta);
      expect(result.total).toBe(100003);
      expect(result.entry).toEqual([]);
      expect(result.link).toHaveLength(1);
      expect(
        result.meta!.extension.map((b: any) => b.extension.at(-1).valueInteger)
      ).toEqual([100003, 100003]);
      for (const sort of ["_id", "-modified,_id"]) {
        const page = await engine.search(actor, "Task?_facet=status,owner&_sort=" + sort + "&_count=10");
        const next = await engine.search(actor, page.link[1].url);
        for (const bundle of [page, next]) {
          expect(bundle.meta).toEqual(result.meta);
          expect(bundle.total).toBe(result.total);
          expect(bundle.entry).toHaveLength(10);
        }
        const ids = [...page.entry, ...next.entry].map(e => e.resource.id);
        expect(new Set(ids).size).toBe(20);
      }
      const none = await engine.search(actor, query + "&status=completed");
      expect(none.total).toBe(0);
      expect(none.meta).toBeUndefined();
    } finally {
      await db.close();
    }
  },
  60000
);

test.skipIf(!url)("snapshot links require the issuing worker and the original grant, restart recovers by fresh search", async () => {
  const { db, dsn } = await fresh();
  const base = "http://localhost/fhir";
  const grant = { actor: "viewer", epoch: "1", scopes: ["public"] };
  const first = base + "/Basic?_sort=_id&_count=1&_total=accurate";

  // Independent OS processes, same DB, grant and public base. Each child tries
  // a previous link before starting its own replacement search.
  async function worker(next: string) {
    const child = Bun.spawn([process.execPath, "-e", `
      import { SQL } from "bun";
      import { Engine } from "./store";
      const { base, grant, next, first } = JSON.parse(process.env.INPUT);
      const db = new SQL(process.env.ENGINE_TEST_DB);
      const engine = new Engine(db, base);
      const prior = await engine.handle(new Request(next), grant);
      const fresh = await engine.handle(new Request(first), grant);
      console.log(JSON.stringify({ status: prior.status, error: await prior.json(), page: await fresh.json() }));
      await db.close();
    `], {
      cwd: import.meta.dir,
      env: { ENGINE_TEST_DB: dsn, INPUT: JSON.stringify({ base, grant, next, first }) },
      stdout: "pipe", stderr: "pipe",
    });
    expect(await child.exited, await new Response(child.stderr).text()).toBe(0);
    const result = JSON.parse(await new Response(child.stdout).text());
    expect(result.status).toBe(410);
    expect(result.error.resourceType).toBe("OperationOutcome");
    expect(result.page.total).toBe(2);
    expect(result.page.entry[0].resource.id).toBe("a");
    expect(JSON.stringify(result)).not.toContain("hidden");
    return result.page.link.find((l: any) => l.relation === "next").url;
  }

  try {
    await seed(db, ["a", "hidden", "z"].map(id => ({
      scope: id === "hidden" ? "ops" : "public",
      resource: { resourceType: "Basic", id, code: { text: id } },
    })));
    const engine = new Engine(db, base);
    const page: any = await (await engine.handle(new Request(first), grant)).json();
    const next = page.link.find((l: any) => l.relation === "next").url;
    const afterExit = await worker(next);
    await worker(afterExit);
    expect((await engine.handle(new Request(next), { ...grant, epoch: "2" })).status).toBe(410);
    const same: any = await (await engine.handle(new Request(next), grant)).json();
    expect(same.entry.map((e: any) => e.resource.id)).toEqual(["z"]);
  } finally {
    await db.close();
  }
}, 15000);
