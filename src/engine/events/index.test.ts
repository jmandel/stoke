import { SQL } from "bun";
import { test, describe, expect, afterEach, beforeEach } from "bun:test";
import { initialize } from "../store";
import { transaction } from "../commit";
import { installEvents, registerConsumer, unregisterConsumer, deliverOne } from "./index";
import type { Delivery, Notice } from "./index";

const url = process.env.ENGINE_TEST_DB;
const sub = { id: "durable-1", actor: "chair", kinds: ["Task"] };
async function fresh() {
  const name = "events_" + crypto.randomUUID().replaceAll("-", "");
  const admin = new SQL(url!);
  try {
    await admin.unsafe("create database " + name);
  } finally {
    await admin.close();
  }
  const target = new URL(url!);
  target.pathname = "/" + name;
  const db = new SQL(target.href);
  await initialize(db);
  await installEvents(db);
  return { db, dsn: target.href };
}

describe.skipIf(!url)("Durable event delivery", () => {
  let db: SQL, dsn: string;
  const seen: Notice[] = [];
  const handler: Delivery = {
    resolveAccess: async (tx, actor) => {
      const [row] = await tx`select scopes,allowed from test_authority where actor=${actor}`;
      return row ? { actor, epoch: "1", scopes: row.scopes, only: row.allowed ?? undefined } : null;
    },
    send: async (notice) => {
      seen.push(notice);
    },
  };
  async function change(id: string, scope = "private", method = "PUT") {
    const resource =
      method === "PUT"
        ? { resourceType: "Task", id, intent: "order", status: "requested", description: "never sent" }
        : undefined;
    return transaction(
      db,
      { scope, actor: "editor" },
      {
        resourceType: "Bundle",
        type: "transaction",
        entry: [{ resource, request: { method, url: "Task/" + id } }],
      }
    );
  }
  beforeEach(async () => {
    seen.length = 0;
    ({ db, dsn } = await fresh());
    await db`create table test_authority(actor text primary key,scopes jsonb,allowed jsonb)`;
    await db`insert into test_authority values ('chair','["public","private"]',null),('guest','["public"]',null)`;
    await registerConsumer(db, sub);
  });
  afterEach(async () => {
    await db?.close();
  });
  test("fanout is atomic, scoped and filters by type", async () => {
    const guest = { ...sub, id: "durable-2", actor: "guest" };
    await registerConsumer(db, guest);
    await registerConsumer(db, { ...sub, id: "pages", kinds: ["Composition"] });
    await expect(registerConsumer(db, { ...guest, actor: "chair" })).rejects.toThrow("identity");
    await expect(
      transaction(
        db,
        { actor: "test", scope: "private" },
        {
          resourceType: "Bundle",
          type: "transaction",
          entry: [
            {
              request: { method: "PUT", url: "Task/valid" },
              resource: { resourceType: "Task", id: "valid", intent: "order", status: "requested" },
            },
            { request: { method: "PUT", url: "Task/invalid" }, resource: { resourceType: "Task", id: "invalid" } },
          ],
        }
      )
    ).rejects.toThrow();
    expect(await deliverOne(db, sub.id, handler)).toBe("idle");
    await change("private");
    expect(await deliverOne(db, "pages", handler)).toBe("idle");
    expect(await deliverOne(db, guest.id, handler)).toBe("suppressed");
    expect(await deliverOne(db, sub.id, handler)).toBe("delivered");
    expect(seen).toEqual([{ id: expect.any(String), key: "Task/private", version: 1, deleted: false }]);
    await change("public", "public");
    expect(await deliverOne(db, guest.id, handler)).toBe("delivered");
    expect(await deliverOne(db, sub.id, handler)).toBe("delivered");
    expect(seen[1].id).not.toBe(seen[2].id);
  });
  test("identity is resolved again on retry after revocation and filtered to a delegated issue", async () => {
    await change("one");
    const failed = {
      ...handler,
      send: async () => {
        throw Error("transient");
      },
    };
    await expect(deliverOne(db, sub.id, failed)).rejects.toThrow("transient");
    await db`update test_authority set scopes='["public"]' where actor='chair'`;
    await db`update event_delivery set available_at=now()`;
    expect(await deliverOne(db, sub.id, handler)).toBe("suppressed");
    await db`update test_authority set scopes='["public","private"]',allowed='["Task/two"]' where actor='chair'`;
    await change("one");
    await change("two");
    for (let i = 0; i < 2; i++) await deliverOne(db, sub.id, handler);
    expect(seen.map((x) => x.key)).toEqual(["Task/two"]);
    await change("two");
    await db`delete from test_authority where actor='chair'`;
    expect(await deliverOne(db, sub.id, handler)).toBe("suppressed");
    expect(seen.length).toBe(1);
  });
  test("a stalled sender cannot block another resource or acknowledge a reclaimed lease", async () => {
    await change("a");
    await change("a");
    await change("b");
    let release!: () => void, entered!: () => void;
    const blocked = new Promise<void>((resume) => {
      release = resume;
    });
    const started = new Promise<void>((ready) => {
      entered = ready;
    });
    const first = deliverOne(db, sub.id, {
      ...handler,
      send: async (notice) => {
        seen.push(notice);
        entered();
        await blocked;
      },
    });
    await started;
    try {
      expect(await deliverOne(db, sub.id, handler)).toBe("delivered");
      expect(seen.map((x) => x.key)).toEqual(["Task/a", "Task/b"]);
      expect(await deliverOne(db, sub.id, handler)).toBe("idle");
      await db`update event_delivery set available_at=now() where lease is not null`;
      expect(await deliverOne(db, sub.id, handler)).toBe("delivered");
      expect(seen[0].id).toBe(seen[2].id);
    } finally {
      release();
    }
    expect(await first).toBe("lost");
    expect(await deliverOne(db, sub.id, handler)).toBe("delivered");
    expect(seen[3].version).toBe(2);
  });
  test("a worker exits after sending but before acknowledgment, recovery uses the same id", async () => {
    await change("crash");
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `
     import {SQL} from "bun";
     import {deliverOne} from "./index";
     const db=new SQL(process.env.ENGINE_TEST_DB);
     await deliverOne(db,"durable-1",{
       resolveAccess:async(tx,actor)=>({actor,epoch:"1",scopes:["private"]}),
       send:async notice=>{
         console.log(notice.id);
         process.exit(23);
       }
     });
   `,
      ],
      { cwd: import.meta.dir, env: { ENGINE_TEST_DB: dsn }, stdout: "pipe", stderr: "pipe" }
    );
    expect(await child.exited, await new Response(child.stderr).text()).toBe(23);
    const id = (await new Response(child.stdout).text()).trim();
    expect(id).toMatch(/^[0-9a-f]{64}$/);
    expect(await deliverOne(db, sub.id, handler)).toBe("idle");
    await db`update event_delivery set available_at=now() where lease is not null`;
    expect(await deliverOne(db, sub.id, handler)).toBe("delivered");
    expect(seen[0].id).toBe(id);
    expect(await deliverOne(db, sub.id, handler)).toBe("idle");
  });
  test("restart resumes pending work, including tombstones, without replaying acknowledged changes", async () => {
    await change("gone");
    await change("gone", "private", "DELETE");
    expect(await deliverOne(db, sub.id, handler)).toBe("delivered");
    await db.close();
    db = new SQL(dsn);
    await installEvents(db);
    await registerConsumer(db, sub, true);
    expect(await deliverOne(db, sub.id, handler)).toBe("delivered");
    expect(seen[1]).toMatchObject({ key: "Task/gone", deleted: true, version: 2 });
    expect(await deliverOne(db, sub.id, handler)).toBe("idle");
    await registerConsumer(db, { ...sub, id: "new" });
    expect(await deliverOne(db, "new", handler)).toBe("idle");
    await registerConsumer(db, { ...sub, id: "recovery" }, true);
    expect(await deliverOne(db, "recovery", handler)).toBe("delivered");
    expect(seen[2].version).toBe(1);
    await unregisterConsumer(db, "recovery");
    expect(await deliverOne(db, "recovery", handler)).toBe("idle");
  });
});
