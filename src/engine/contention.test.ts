import { SQL } from "bun";
import { test, expect } from "bun:test";
import { initialize, seed } from "./store";
import { transaction } from "./commit";

test.skipIf(!process.env.ENGINE_TEST_DB)(
  "twenty independent minutes and provenance updates commit under synchronized bursts",
  async () => {
    const url = new URL(process.env.ENGINE_TEST_DB!);
    const admin = new SQL(url.href);
    const name = "burst_" + crypto.randomUUID().replaceAll("-", "");
    await admin.unsafe("create database " + name);
    await admin.close();
    url.pathname = "/" + name;
    const db = new SQL(url.href, { max: 10 });
    const other = new SQL(url.href, { max: 10 });
    try {
      await initialize(db);
      const author = { reference: "Practitioner/editor" };
      const rooms = Array.from({ length: 20 }, (_, i) => ({
        resourceType: "Composition",
        id: "room-" + i,
        status: "preliminary",
        title: "Minutes " + i,
        date: "2026-12-14T00:00:00Z",
        type: { text: "Minutes" },
        author: [author],
        section: [
          {
            text: {
              status: "generated",
              div:
                '<div xmlns="http://www.w3.org/1999/xhtml">' +
                "Minutes FHIR-1234 ".repeat(2800) +
                "</div>",
            },
          },
        ],
      }));
      await seed(
        db,
        [{ resourceType: "Practitioner", id: "editor" }, ...rooms].map(
          (resource) => ({ scope: "public", resource })
        )
      );
      await db`analyze`;
      const waves = Number(process.env.ENGINE_BURSTS ?? 3);
      for (let wave = 1; wave <= waves; wave++) {
        const results = await Promise.allSettled(
          rooms.map(async (room, index) => {
            const key = "Composition/" + room.id;
            return transaction(
              index % 2 ? db : other,
              { scope: "public", actor: "editor" },
              {
                resourceType: "Bundle",
                type: "transaction",
                entry: [
                  {
                    resource: {
                      ...room,
                      title: room.title + " revision " + wave,
                    },
                    request: {
                      url: key,
                      method: "PUT",
                      ifMatch: 'W/"' + wave + '"',
                    },
                  },
                  {
                    resource: {
                      resourceType: "Provenance",
                      id: room.id + "-" + wave,
                      recorded: room.date,
                      agent: [{ who: author }],
                      target: [{ reference: key }],
                    },
                    request: {
                      url: "Provenance/" + room.id + "-" + wave,
                      method: "PUT",
                    },
                  },
                ],
              }
            );
          })
        );
        const failed = results.filter((r) => r.status === "rejected");
        if (failed.length) {
          console.error("Failed writes", failed.length, "wave", wave);
          throw failed[0].reason;
        }
      }
      const [result] =
        await db`select count(*)::int as n from revision where key like 'Composition/%'`;
      expect(result.n).toBe((waves + 1) * 20);
      const proof =
        await db`select key,body from revision where key like 'Provenance/%'`;
      expect(proof.length).toBe(waves * 20);
      for (const row of proof) {
        const [, room, version] = row.key.split("-");
        expect(JSON.parse(row.body).target[0].reference).toBe(
          "Composition/room-" + room + "/_history/" + (Number(version) + 1)
        );
      }
    } finally {
      await other.close();
      await db.close();
    }
  },
  60000
);

test.skipIf(!process.env.ENGINE_TEST_DB)(
  "worker scheduling holds overlapping keys through failure and leaves unrelated keys available",
  async () => {
    const { admitWrite } = await import("./writeAdmission");
    const a = new SQL(process.env.ENGINE_TEST_DB!, { max: 1 });
    const b = new SQL(process.env.ENGINE_TEST_DB!, { max: 1 });
    const c = new SQL(process.env.ENGINE_TEST_DB!, { max: 1 });
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const one = crypto.randomUUID(), two = crypto.randomUUID();
    const order: string[] = [];
    const first = admitWrite(a, new Set([one, two]), async () => {
      order.push("first");
      entered.resolve();
      await release.promise;
      order.push("abort");
      throw new Error("conditional conflict");
    }).catch((e: Error) => e.message);
    try {
      await entered.promise;
      const [worker] = await b`select pg_backend_pid() as id`;
      const second = admitWrite(b, new Set([two, one]), async () => {
        order.push("second");
        return 42;
      });
      const deadline = performance.now() + 2000;
      while (true) {
        const blocked = await c`select 1 from pg_locks where pid=${worker.id}
          and locktype='advisory' and not granted`;
        if (blocked.length) break;
        if (performance.now() > deadline) throw Error("Worker never waited for the shared key");
        await Bun.sleep(5);
      }
      await admitWrite(c, new Set([crypto.randomUUID()]), async () => { order.push("other"); });
      release.resolve();
      expect(await first).toBe("conditional conflict");
      expect(await second).toBe(42);
      expect(order).toEqual(["first", "other", "abort", "second"]);
    } finally {
      release.resolve();
      await Promise.all([a.close(), b.close(), c.close()]);
    }
  }
);

test.skipIf(!process.env.ENGINE_TEST_DB)(
  "locks pool supports >4 concurrent unrelated writers and attempt>=4 retry never freezes unrelated scopes",
  async () => {
    const { admitWrite } = await import("./writeAdmission");
    const { LOCKS_POOL_MAX } = await import("./proxy");
    const { executeCommand } = await import("./commit");
    expect(LOCKS_POOL_MAX).toBeGreaterThanOrEqual(16);

    // 1) Verify >4 (8) concurrent unrelated writers enter admitWrite simultaneously on LOCKS_POOL_MAX.
    const url = new URL(process.env.ENGINE_TEST_DB!);
    const admin = new SQL(url.href);
    const name = "locks_" + crypto.randomUUID().replaceAll("-", "");
    await admin.unsafe("create database " + name);
    await admin.close();
    url.pathname = "/" + name;
    const locks = new SQL(url.href, { max: LOCKS_POOL_MAX, idleTimeout: 30 });
    const db = new SQL(url.href, { max: 10 });
    try {
      await initialize(db);
      const total = 8;
      let arrived = 0;
      const allEntered = Promise.withResolvers<void>();
      const releaseAll = Promise.withResolvers<void>();
      const jobs = Array.from({ length: total }, (_, i) =>
        admitWrite(locks, new Set([`unrelated-key-${i}`]), async () => {
          arrived++;
          if (arrived === total) allEntered.resolve();
          await releaseAll.promise;
          return i;
        }),
      );
      await Promise.race([
        allEntered.promise,
        Bun.sleep(3000).then(() => { throw Error(`Only ${arrived}/${total} concurrent writers entered admitWrite`); }),
      ]);
      releaseAll.resolve();
      expect(await Promise.all(jobs)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);

      // 2) Verify an attempt>=4 writer does NOT lock write_gate in SHARE ROW EXCLUSIVE mode
      //    so unrelated scopes (e.g. user:alice My Agenda) and unrelated public keys commit
      //    concurrently while the attempt>=4 writer is inside its SERIALIZABLE transaction.
      let attemptCount = 0;
      const inAttempt5 = Promise.withResolvers<void>();
      const finishAttempt5 = Promise.withResolvers<void>();
      const hotWriter = executeCommand(
        db,
        { actor: "Practitioner/hot", scope: "public" },
        "transaction",
        '{"hot":1}',
        async () => {
          attemptCount++;
          if (attemptCount <= 4) {
            const err: any = new Error("simulated serialization failure");
            err.errno = "40001";
            throw err;
          }
          inAttempt5.resolve();
          await finishAttempt5.promise;
          return () => ({
            resourceType: "Bundle",
            type: "transaction",
            entry: [{
              request: { method: "PUT", url: "Basic/hot-1" },
              resource: { resourceType: "Basic", id: "hot-1", code: { text: "hot" } },
            }],
          });
        },
      );
      await inAttempt5.promise;
      // While hotWriter is parked inside attempt >= 4's SERIALIZABLE transaction,
      // unrelated user:alice and public Basic/other-1 writes must commit immediately (zero DB-wide freeze!).
      const [userRes, otherPubRes] = await Promise.race([
        Promise.all([
          transaction(db, { actor: "Practitioner/alice", scope: "user:alice" }, {
            resourceType: "Bundle",
            type: "transaction",
            entry: [{
              request: { method: "PUT", url: "Basic/my-agenda-alice" },
              resource: { resourceType: "Basic", id: "my-agenda-alice", code: { text: "agenda" } },
            }],
          }),
          transaction(db, { actor: "Practitioner/bob", scope: "public" }, {
            resourceType: "Bundle",
            type: "transaction",
            entry: [{
              request: { method: "PUT", url: "Basic/other-wiki" },
              resource: { resourceType: "Basic", id: "other-wiki", code: { text: "wiki" } },
            }],
          }),
        ]),
        Bun.sleep(3000).then(() => { throw Error("Unrelated writers were frozen by attempt>=4 write_gate lock!"); }),
      ]);
      expect(userRes.entry[0].response.status).toBe("201 Created");
      expect(otherPubRes.entry[0].response.status).toBe("201 Created");
      finishAttempt5.resolve();
      const hotRes = await hotWriter;
      expect(hotRes.entry[0].response.status).toBe("201 Created");
      expect(attemptCount).toBe(5);
    } finally {
      await Promise.all([locks.close(), db.close()]);
    }
  },
  20000
);
