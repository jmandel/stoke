import { SQL } from "bun";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { transaction } from "../commit";
import { nativeEngine } from "../proxy";
import { Engine, initialize, seed } from "../store";
import { nativeFhirStore } from "../../server/fhirStore";
import { liveEvents } from "../../live/server";
import { EXT_SUB, topicUrl } from "../../live/topics";
import { authorityScope, issueAccess, resolveAccess, subscriptionScope } from "./index";
import { adminRoster } from "./policy";

const url = process.env.ENGINE_TEST_DB;
const migrationSql = readFileSync(join(import.meta.dir, "subscription-scope.sql"), "utf8");
const BASE = "http://127.0.0.1:8000/fhir";

const sampleSubscription = (id: string) => ({
  resourceType: "Subscription",
  id,
  status: "active",
  reason: "unit test",
  criteria: "https://stoke.exe.xyz/fhir/SubscriptionTopic/space",
  channel: { type: "rest-hook", endpoint: "https://example.invalid/hook" },
});

describe.skipIf(!url)("Subscription system:subscription storage invariant (PG16)", () => {
  let db: SQL;
  let dbName: string;
  let dbDsn: string;
  let engine: Engine;

  beforeAll(async () => {
    const dsn = new URL(url!);
    dbName = "sub_scope_" + crypto.randomUUID().replaceAll("-", "");
    const admin = new SQL(url!);
    try {
      await admin.unsafe("create database " + dbName);
    } finally {
      await admin.close();
    }
    dsn.pathname = "/" + dbName;
    dbDsn = dsn.href;
    db = new SQL(dbDsn);
    await initialize(db);
    await seed(db, [
      { scope: "public", resource: { resourceType: "Practitioner", id: "alice", active: true } },
      { scope: "public", resource: { resourceType: "Practitioner", id: "bob", active: true } },
      { scope: "public", resource: { resourceType: "Practitioner", id: "op", active: true } },
      {
        scope: authorityScope,
        resource: {
          resourceType: "Group",
          id: adminRoster.slice("Group/".length),
          type: "practitioner",
          active: true,
          actual: true,
          member: [{ entity: { reference: "Practitioner/op" } }],
        },
      },
    ]);
    engine = new Engine(db, BASE);
  });

  afterAll(async () => {
    await db?.close();
    if (url && dbName) {
      const admin = new SQL(url);
      try {
        await admin.unsafe(`drop database if exists ${dbName} with (force)`);
      } finally {
        await admin.close();
      }
    }
  });

  test("write guard enforces (kind === Subscription) === (scope === system:subscription)", async () => {
    // Public-scope write of Subscription MUST fail with 403
    await expect(
      transaction(db, { actor: "Practitioner/alice", scope: "public", base: BASE }, {
        resourceType: "Bundle",
        type: "transaction",
        entry: [{ resource: sampleSubscription("bad-public"), request: { method: "PUT", url: "Subscription/bad-public" } }],
      }),
    ).rejects.toMatchObject({ status: 403 });

    // system:subscription-scope write of non-Subscription MUST fail with 403
    await expect(
      transaction(db, { actor: "synthetic-proxy", scope: subscriptionScope, base: BASE }, {
        resourceType: "Bundle",
        type: "transaction",
        entry: [{ resource: { resourceType: "Task", id: "bad-task", status: "requested", intent: "order" }, request: { method: "PUT", url: "Task/bad-task" } }],
      }),
    ).rejects.toMatchObject({ status: 403 });
  });

  test("PG16 RLS hides system:subscription rows from anon, other user, broad agent, and operator across all read surfaces", async () => {
    const subStore = nativeFhirStore(db, engine, BASE, subscriptionScope);
    const putRes = await subStore.put("Subscription/sub-rls-1", sampleSubscription("sub-rls-1"));
    expect(putRes.status).toBe(201);

    // Owner/subscription service path still reads it
    const owned = await subStore.read("Subscription/sub-rls-1");
    expect(owned?.id).toBe("sub-rls-1");

    const callers = [
      { name: "anonymous", access: (tx: any) => resolveAccess(tx, null) },
      { name: "bob", access: (tx: any) => resolveAccess(tx, { actor: "bob", practitioner: "Practitioner/bob", epoch: "s1" }) },
      { name: "broad-agent", access: (tx: any) => issueAccess(tx, { actor: "Basic/tok-1", practitioner: "Practitioner/alice", epoch: "tok-1" }) },
      { name: "operator", access: (tx: any) => resolveAccess(tx, { actor: "op", practitioner: "Practitioner/op", epoch: "s-op" }) },
    ];

    for (const caller of callers) {
      // 1. System search with _type=Subscription
      const typeRes = await engine.handle(new Request(`${BASE}?_type=Subscription`), caller.access);
      expect(typeRes.status).toBe(200);
      expect(((await typeRes.json()) as any).entry ?? []).toHaveLength(0);

      // 2. System _history
      const histRes = await engine.handle(new Request(`${BASE}/_history`), caller.access);
      expect(histRes.status).toBe(200);
      const histEntries = ((await histRes.json()) as any).entry ?? [];
      expect(histEntries.some((e: any) => e.resource?.resourceType === "Subscription" || String(e.request?.url ?? "").startsWith("Subscription/"))).toBe(false);

      // 3. Instance _history (404 hides existence completely)
      const instHist = await engine.handle(new Request(`${BASE}/Subscription/sub-rls-1/_history`), caller.access);
      expect(instHist.status).toBe(404);

      // 4. Batch read (search + direct read)
      const batchRes = await engine.handle(
        new Request(BASE, {
          method: "POST",
          headers: { "content-type": "application/fhir+json" },
          body: JSON.stringify({
            resourceType: "Bundle",
            type: "batch",
            entry: [
              { request: { method: "GET", url: "Subscription?_count=10" } },
              { request: { method: "GET", url: "Subscription/sub-rls-1" } },
            ],
          }),
        }),
        caller.access,
      );
      expect(batchRes.status).toBe(200);
      const batchJson = (await batchRes.json()) as any;
      expect(batchJson.entry[0].resource?.entry ?? []).toHaveLength(0);
      expect(batchJson.entry[1].response?.status).toMatch(/^404/);

      // 5. _filter search
      const filterRes = await engine.handle(
        new Request(`${BASE}/Subscription?_filter=${encodeURIComponent('status eq "active"')}`),
        caller.access,
      );
      expect(filterRes.status).toBe(200);
      expect(((await filterRes.json()) as any).entry ?? []).toHaveLength(0);
    }
  });

  test("liveEvents.route allows owner GET Subscription/<id> and /_history on native PG while blocking others", async () => {
    const pubStore = nativeFhirStore(db, engine, BASE, "public");
    const subStore = nativeFhirStore(db, engine, BASE, subscriptionScope);
    // Persist a stored rest-hook Subscription owned by alice in system:subscription
    const storedSub = {
      resourceType: "Subscription",
      id: "sub-owner-read-1",
      status: "active",
      reason: "owner read regression",
      criteria: topicUrl("issue-changed"),
      extension: [
        { url: EXT_SUB.owner, valueReference: { reference: "Practitioner/alice" } },
      ],
      channel: {
        type: "rest-hook",
        endpoint: "https://example.org/webhook",
        payload: "application/fhir+json",
      },
    };
    const putRes = await subStore.put("Subscription/sub-owner-read-1", storedSub);
    expect(putRes.status).toBe(201);

    const live = liveEvents({
      upstream: BASE,
      publicUrl: "http://127.0.0.1:8000",
      production: false,
      pepper: "test-pepper-0123456789",
      native: true,
      fhirFetch: pubStore.fetch,
      subscriptionFetch: subStore.fetch,
      read: (p) => pubStore.read(p),
      deny: (status, message) => Object.assign(new Error(message), { status }),
      tokenActive: async () => true,
      mayWriteDoc: async () => undefined,
    });
    await live.start();
    try {
      const alice = { practitioner: "alice", method: "github" };
      const bob = { practitioner: "bob", method: "github" };

      // Owner reads their own stored Subscription/<id> and /_history via live.route -> 200!
      const ownerGet = await live.route(new Request(`${BASE}/Subscription/sub-owner-read-1`), "Subscription/sub-owner-read-1", alice);
      expect(ownerGet?.status).toBe(200);
      expect(((await ownerGet!.json()) as any).id).toBe("sub-owner-read-1");

      const ownerHist = await live.route(
        new Request(`${BASE}/Subscription/sub-owner-read-1/_history`),
        "Subscription/sub-owner-read-1/_history",
        alice,
      );
      expect(ownerHist?.status).toBe(200);
      expect((((await ownerHist!.json()) as any).entry ?? []).length).toBeGreaterThanOrEqual(1);

      // Non-owner and anonymous are denied via live.route AND see 404 via public store
      const bobGet = await live.route(new Request(`${BASE}/Subscription/sub-owner-read-1`), "Subscription/sub-owner-read-1", bob);
      expect(bobGet?.status).toBe(403);
      const anonGet = await live.route(new Request(`${BASE}/Subscription/sub-owner-read-1`), "Subscription/sub-owner-read-1", {});
      expect(anonGet?.status).toBe(403);
      expect((await pubStore.fetch("Subscription/sub-owner-read-1")).status).toBe(404);
    } finally {
      live.backstop.stop();
      live.subs.stop();
      await live.docs.stop();
    }
  });

  test("boot gate fails closed on legacy scope='public' Subscriptions until subscription-scope.sql is run", async () => {
    // Seed a legacy public-scope Subscription row + tombstone directly (bypassing commit.ts guard)
    await seed(db, [
      { scope: "public", resource: sampleSubscription("legacy-live") },
      { scope: "public", resource: sampleSubscription("legacy-dead") },
    ]);
    await db`update resource set deleted = true where key = 'Subscription/legacy-dead'`;

    // Startup MUST fail closed
    await expect(nativeEngine(dbDsn)).rejects.toThrow(/Legacy Subscription rows exist/);

    // Run idempotent migration (twice, to prove idempotency) on a dedicated single connection (like psql)
    const mig = new SQL({ url: dbDsn, max: 1 });
    try {
      await mig.unsafe(migrationSql);
      await mig.unsafe(migrationSql);
    } finally {
      await mig.close();
    }

    // Boot now succeeds and legacy live Subscription is readable via subscriptionFetch but hidden from public
    const started = await nativeEngine(dbDsn);
    try {
      const subRes = await started.subscriptionFetch("Subscription/legacy-live");
      expect(subRes.status).toBe(200);
      const pubRes = await started.store.fetch("Subscription/legacy-live");
      expect(pubRes.status).toBe(404);
    } finally {
      await started.close();
    }
  });
});
