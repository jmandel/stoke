import type { SQL } from "bun";
import { expect, test } from "bun:test";
import { EXT, fieldExtension, involvedOf, spaceToGroup } from "../../model";
import { policyResource } from "../access";
import { checkStoredReferences, transaction } from "../commit";
import { decisionFixtures } from "../decisions";
import { withRuntimeRoles } from "../roles/fixture";
import { scopedRead, seed } from "../store";
import { ScopedService } from "./index";

const pg = test.skipIf(!process.env.ENGINE_TEST_DB);
const base = "http://localhost/fhir";
const readers = ["load-reader-233", "load-reader-324"];
const people = readers.map((id) => "Practitioner/" + id);
const tasks = ["Task/jira-fhir-28018", "Task/jira-fhir-28028"];
const anonymous = { actor: "anonymous", epoch: "public", scopes: ["public"] };

function mutate(owner: SQL, scope: string, url: string, resource?: any) {
  return transaction(
    owner,
    { actor: "fixture", scope },
    {
      resourceType: "Bundle",
      type: "transaction",
      entry: [
        {
          request: resource ? { method: "PUT", url, ifMatch: 'W/"1"' } : { method: "DELETE", url },
          resource,
        },
      ],
    }
  );
}

// Two public Jira-shaped Tasks share the Security space in the R84 sample.
// Only the 'mismatch' fixture deliberately seeds a broken cross-scope link.
async function setup(owner: SQL, mode: "public" | "restricted" | "mismatch") {
  const {
    seed: [template, ...resources],
  } = await decisionFixtures();
  template.extension = template.extension.map((e: any) =>
    e.url === EXT.issueField && e.extension[0].valueCode === "workgroup"
      ? fieldExtension({ key: "workgroup", type: "choice" }, "Security")
      : e
  );
  const group = spaceToGroup({
    id: "security",
    key: "SEC",
    name: "Security",
    members: ["sam"],
    trackers: ["tracker-fhir"],
    description: "",
    color: "#143f85",
  });
  const scope = mode === "public" ? "public" : "restricted";
  const policy = policyResource({
    id: "visibility",
    root: "Group/security",
    scope: "restricted",
    managers: ["Practitioner/sam"],
    readers: [{ kind: "person", reference: people[0] }],
  });
  await seed(owner, [
    ...resources.map((resource) => ({ resource, scope: "public" })),
    ...readers.map((id) => ({
      resource: { resourceType: "Practitioner", id, active: true },
      scope: "public",
    })),
    { resource: group, scope },
    { resource: policy, scope: "authority" },
    ...tasks.map((key) => {
      const resource = structuredClone(template);
      resource.id = key.split("/")[1];
      resource.identifier[0].value = "FHIR-" + key.slice(-5);
      resource.extension.find((e: any) => e.url === EXT.issueSpace).valueReference.reference =
        "Group/security";
      return { resource, scope: mode === "restricted" ? "restricted" : "public" };
    }),
  ]);
  await mutate(owner, scope, "Group/security", group);
}

function endpoint(db: SQL) {
  const service = new ScopedService(db, base, crypto.randomUUID());
  // The trusted fixture host resolves only the two test pickers.
  return Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const id = request.headers.get("x-stoke-acting-as") ?? "";
      return service.handle(request, people[readers.indexOf(id)]);
    },
  });
}

const post = (url: URL, parent: string, actor: number) => async () => {
  const response = await fetch(new URL("/fhir/Communication", url), {
    method: "POST",
    headers: {
      "x-stoke-acting-as": readers[actor],
      "content-type": "application/fhir+json",
      "idempotency-key": parent + "-" + actor,
    },
    body: JSON.stringify({
      resourceType: "Communication",
      status: "completed",
      partOf: [{ reference: parent }],
      payload: [{ contentString: "Review " + parent + " " + actor }],
    }),
  });
  return { status: response.status, body: await response.json() };
};

// Observe the actual blocked backends before changing authority or releasing
// the issue locks. Promise.all alone wouldn't prove any transactions overlapped.
async function contend(
  owner: SQL,
  workflow: string,
  calls: ReturnType<typeof post>[],
  change?: () => Promise<unknown>
) {
  const { pending } = await owner.begin(async (tx) => {
    await tx`select key from resource where key in ${tx(tasks)} order by key for update`;
    const pending = Promise.all(calls.map((call) => call()));
    const until = Date.now() + 5000;
    while (true) {
      const [{ waiting }] = await owner`select count(*)::int waiting from pg_stat_activity
        where usename=${workflow} and cardinality(pg_blocking_pids(pid))>0`;
      if (waiting === calls.length) break;
      if (Date.now() > until)
        throw Error("Expected " + calls.length + " blocked writers, saw " + waiting);
      await Bun.sleep(10);
    }
    await change?.();
    return { pending };
  });
  return pending;
}

async function counts(owner: SQL) {
  const [row] = await owner`select
    (select count(*)::int from receipt) receipts,
    (select count(*)::int from outbox where key like 'Communication/%' or key like 'Provenance/%' or key like 'Task/%') events,
    (select count(*)::int from revision where key like 'Communication/%') comments,
    (select count(*)::int from revision where key like 'Provenance/%') proofs`;
  return row;
}

for (const mode of ["public", "mismatch"] as const) {
  pg(
    "R84 concurrent comments and receipt replay with " + mode + " references",
    async () => {
      await withRuntimeRoles(async (owner, _read, write, workflow) => {
        await setup(owner, mode);
        const check = scopedRead(write, anonymous, (tx) =>
          checkStoredReferences(tx, [...tasks, ...people], "public", base)
        );
        if (mode === "public") await check;
        else await expect(check).rejects.toMatchObject({ status: 422 });
        const a = endpoint(write),
          b = endpoint(write);
        try {
          // Even if the sender can read the Group, the audience of a public
          // Task must be able to read each reference on the participant update.
          for (const id of readers) {
            const group = await fetch(new URL("/fhir/Group/security", a.url), {
              headers: { "x-stoke-acting-as": id },
            });
            const visible = mode === "public" || id === readers[0];
            expect(group.status).toBe(visible ? 200 : 404);
            if (visible) expect((await group.json()).meta.versionId).toBe("2");
          }
          const before = await counts(owner);
          const results = await contend(
            owner,
            workflow,
            tasks.flatMap((key, i) => [
              post(a.url, key, i),
              post(b.url, key, i),
              post(b.url, key, 1 - i),
            ])
          );
          if (mode === "mismatch") {
            for (const result of results) {
              expect(result.status).toBe(422);
              expect(JSON.stringify(result.body)).toContain("Missing or unavailable reference");
              expect(JSON.stringify(result.body)).not.toContain("Group/security");
            }
            expect(await counts(owner)).toEqual(before);
          } else {
            expect(results.map((r) => r.status)).toEqual(Array(6).fill(201));
            for (const i of [0, 1]) {
              const [first, retry, other] = results.slice(i * 3);
              expect(first.body).toEqual(retry.body);
              expect(first.body.id).not.toBe(other.body.id);
              const read = await fetch(new URL("/fhir/Communication/" + first.body.id, b.url));
              expect(await read.json()).toEqual(first.body);
              expect(first.body.sender.reference).toBe(people[i]);
              expect(first.body.partOf[0].reference).toBe(tasks[i]);
            }
            expect(await counts(owner)).toEqual({
              receipts: before.receipts + 4,
              events: before.events + 16,
              comments: 4,
              proofs: 8,
            });
          }
          for (const key of tasks) {
            const response = await fetch(new URL("/fhir/" + key, b.url));
            const parent = await response.json();
            expect(parent.meta.versionId).toBe(mode === "public" ? "3" : "1");
            expect(involvedOf(parent).sort()).toEqual(mode === "public" ? readers : []);
          }
        } finally {
          a.stop(true);
          b.stop(true);
        }
      }, 6);
    },
    20000
  );
}

for (const mode of ["public", "restricted"] as const) {
  pg(
    "waiting " + mode + " comment and replay lose access before the issue lock",
    async () => {
      await withRuntimeRoles(async (owner, _read, write, workflow) => {
        await setup(owner, mode);
        const server = endpoint(write);
        try {
          const retry = post(server.url, tasks[0], 0);
          expect((await retry()).status).toBe(201);
          const before = await counts(owner);
          const results = await contend(
            owner,
            workflow,
            [retry, post(server.url, tasks[1], 0)],
            () =>
              mode === "restricted"
                ? mutate(owner, "authority", "Basic/visibility")
                : mutate(owner, "public", people[0], {
                    resourceType: "Practitioner",
                    id: readers[0],
                    active: false,
                  })
          );
          expect(results.map((r) => r.status)).toEqual(
            mode === "restricted" ? [404, 404] : [401, 401]
          );
          expect(await counts(owner)).toEqual(before);
        } finally {
          server.stop(true);
        }
      }, 4);
    },
    20000
  );
}

pg(
  "concurrent comments by already-involved users take FOR SHARE without FOR UPDATE serialization",
  async () => {
    await withRuntimeRoles(async (owner, _read, write) => {
      await setup(owner, "public");
      const server = endpoint(write);
      try {
        // First comment from each user adds them to Task.involved (v1 -> v2 -> v3).
        expect((await post(server.url, tasks[0], 0)()).status).toBe(201);
        expect((await post(server.url, tasks[0], 1)()).status).toBe(201);
        const beforeTask = await (await fetch(new URL("/fhir/" + tasks[0], server.url))).json();
        expect(beforeTask.meta.versionId).toBe("3");
        expect(involvedOf(beforeTask).sort()).toEqual([...readers].sort());

        // Hold FOR SHARE on parent Task in a separate transaction:
        //   - FOR SHARE is COMPATIBLE with FOR SHARE (concurrent already-involved commenters succeed immediately!)
        //   - FOR SHARE CONFLICTS with FOR UPDATE (would deadlock/timeout if comments took FOR UPDATE!)
        const results = await owner.begin(async (tx) => {
          await tx`select key from resource where key=${tasks[0]} for share`;
          const comment = (actor: number, seq: number) =>
            fetch(new URL("/fhir/Communication", server.url), {
              method: "POST",
              headers: {
                "x-stoke-acting-as": readers[actor],
                "content-type": "application/fhir+json",
                "idempotency-key": `hot-${actor}-${seq}`,
              },
              body: JSON.stringify({
                resourceType: "Communication",
                status: "completed",
                partOf: [{ reference: tasks[0] }],
                payload: [{ contentString: `Concurrent hot comment ${actor}-${seq}` }],
              }),
            }).then(async (r) => ({ status: r.status, body: await r.json() }));

          return Promise.race([
            Promise.all([
              comment(0, 1),
              comment(1, 1),
              comment(0, 2),
              comment(1, 2),
              comment(0, 3),
              comment(1, 3),
            ]),
            Bun.sleep(4000).then(() => {
              throw Error("Already-involved concurrent commenters blocked behind FOR SHARE (took FOR UPDATE!)");
            }),
          ]);
        });
        expect(results.map((r) => r.status)).toEqual([201, 201, 201, 201, 201, 201]);

        // Parent Task version must remain unchanged ("3") since no new participants were added.
        const afterTask = await (await fetch(new URL("/fhir/" + tasks[0], server.url))).json();
        expect(afterTask.meta.versionId).toBe("3");
      } finally {
        server.stop(true);
      }
    }, 8);
  },
  20000
);
