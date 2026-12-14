import { strict as assert } from "node:assert";
import type { SQL } from "bun";
import { authorityScope, policyResource } from "../src/engine/access";
import { transaction } from "../src/engine/commit";
import { workbenchSeed } from "./engine-workbench";

export function mixedFixture(seed: any[]) {
  workbenchSeed(seed);
  seed.push({
    resourceType: "Practitioner",
    id: "steward",
    name: [{ text: "Policy Steward" }],
  });
  const group = (active: boolean) => ({
    resourceType: "Group",
    id: "committee",
    type: "practitioner",
    actual: true,
    active,
    member: [{ entity: { reference: "Practitioner/drew" } }],
  });
  const rule = policyResource({
    scope: "restricted",
    id: "restricted-policy",
    root: "Basic/tracker-cda",
    readers: [{ kind: "group", reference: "Group/committee" }],
    managers: ["Practitioner/steward"],
  });
  // Do not advertise the restricted tracker from the public space.
  const space = seed.find(
    (r) => r.resourceType === "Group" && r.id === "community"
  );
  space.extension = space.extension.filter(
    (e: any) => e.valueReference?.reference !== "Basic/tracker-cda"
  );
  return {
    records: [
      ...seed.map((resource) => ({
        resource,
        scope:
          resource.id === "tracker-cda" || resource.id?.startsWith("work-cda-")
            ? "restricted"
            : "public",
      })),
      ...[rule, group(true)].map((resource) => ({
        resource,
        scope: authorityScope,
      })),
    ],
    async check(root: string, db: SQL, change: any) {
      const drew = { "x-stoke-acting-as": "drew" };
      const sam = { "x-stoke-acting-as": "sam" };
      const tokens = root + "/auth/agent-tokens";
      const issueToken = (headers: Record<string, string>, id: string) =>
        fetch(tokens, {
          method: "POST",
          headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify({
            label: "Committee scribe",
            scope: "issue:" + id,
            expiresInDays: 1,
          }),
        });
      assert.equal((await issueToken(sam, "work-cda-1")).status, 400);
      const issued = await issueToken(drew, "work-cda-1");
      assert.equal(issued.status, 201);
      const grant: any = await issued.json();
      const agent = { authorization: "Bearer " + grant.token };
      const mine: any = await (await fetch(tokens, { headers: drew })).json();
      assert.equal(mine.tokens.length, 1);
      assert(!JSON.stringify(mine).includes("secretHash"));
      assert.equal(
        ((await (await fetch(tokens, { headers: sam })).json()) as any).tokens
          .length,
        0
      );
      const base = root + "/fhir/";
      const get = (path: string, headers: Record<string, string> = {}) =>
        fetch(base + path, { headers });
      const task = "Task/work-cda-1";
      const search = async (headers: Record<string, string>, total: number) => {
        const response = await get("Task?_count=1", headers);
        assert.equal(response.status, 200);
        assert.match(response.headers.get("cache-control") ?? "", /no-store/);
        const data: any = await response.json();
        assert.equal(data.total, total);
        const next = new URL(
          data.link.find((l: any) => l.relation === "next").url
        );
        assert.equal(next.origin, root);
        return next.href;
      };
      const cursor = await search(drew, 30);
      await search(sam, 2);
      await search({}, 2);
      await search(agent, 3);
      assert.equal((await get(task, agent)).status, 200);
      assert.equal((await get("Task/work-cda-2", agent)).status, 404);
      assert.equal((await get(task, sam)).status, 404);
      assert.equal((await get("Basic/" + grant.id, drew)).status, 404);
      assert.equal((await get("Basic/tracker-cda", drew)).status, 200);
      assert.equal((await get("Device/" + grant.device, drew)).status, 404);
      assert.equal(
        (await get("Basic/" + grant.id + "/_history", agent)).status,
        404
      );
      const post = await fetch(base + "Task/_search", {
        method: "POST",
        headers: drew,
        body: new URLSearchParams({ _summary: "count" }),
      });
      assert.equal(((await post.json()) as any).total, 30);
      const populate = task + "/$populate?transition=resolve-change";
      assert.equal((await get(populate, sam)).status, 404);
      const form = await get(populate, drew);
      assert.equal(form.status, 200);
      const qr = change.bundle.entry[1].resource;
      const submit = (preview = false, asAgent = false) =>
        fetch(
          base + task + (preview ? "/$validate-transition" : "/$transition"),
          {
            method: "POST",
            headers: {
              ...(asAgent ? agent : drew),
              "content-type": "application/fhir+json",
              "if-match": 'W/"1"',
              "idempotency-key": "decision",
            },
            body: JSON.stringify({
              resourceType: "Parameters",
              parameter: [
                { name: "transition", valueCode: "resolve-change" },
                {
                  name: "questionnaireResponse",
                  resource: {
                    resourceType: "QuestionnaireResponse",
                    status: "completed",
                    questionnaire: qr.questionnaire,
                    item: qr.item,
                  },
                },
              ],
            }),
          }
        );
      const preview = await submit(true);
      assert.equal(preview.status, 200, await preview.clone().text());
      assert.equal(
        ((await preview.json()) as any).resourceType,
        "OperationOutcome"
      );
      assert.equal((await get(task, drew)).headers.get("etag"), 'W/"1"');
      assert.equal((await db`select 1 from receipt`).length, 0);
      assert.equal(
        (await db`select 1 from outbox where key=${task}`).length,
        0
      );
      const decision = await submit(false, true);
      assert.equal(decision.status, 200, await decision.clone().text());
      assert.equal(decision.headers.get("etag"), 'W/"2"');
      assert.equal((await submit(false, true)).headers.get("etag"), 'W/"2"');
      const history: any = await (
        await get("Provenance?agent=Device/" + grant.device, drew)
      ).json();
      assert.equal(history.total, 1);
      assert.equal(
        history.entry[0].resource.agent[1].onBehalfOf.reference,
        "Practitioner/drew"
      );
      assert.equal((await get(task, sam)).status, 404);
      assert.equal((await get(task, agent)).headers.get("etag"), 'W/"2"');
      assert.equal((await get(task + "/_history/1", sam)).status, 404);
      assert.equal(
        (
          (await (
            await get("QuestionnaireResponse?subject=" + task, agent)
          ).json()) as any
        ).total,
        1
      );
      assert.equal(
        (
          (await (
            await get("QuestionnaireResponse?subject=" + task, sam)
          ).json()) as any
        ).total,
        0
      );
      await transaction(
        db,
        { scope: authorityScope, actor: "fixture" },
        {
          resourceType: "Bundle",
          type: "transaction",
          entry: [
            {
              request: {
                method: "PUT",
                url: "Group/committee",
                ifMatch: 'W/"1"',
              },
              resource: group(false),
            },
          ],
        }
      );
      await search(drew, 2);
      await search(agent, 2);
      assert.equal((await get(task, drew)).status, 404);
      assert.equal((await submit(false, true)).status, 404);
      assert.equal(
        (
          await fetch(tokens + "/" + grant.id + "/revoke", {
            method: "POST",
            headers: drew,
          })
        ).status,
        200
      );
      assert.equal((await get(task, agent)).status, 401);

      assert.equal((await fetch(cursor, { headers: drew })).status, 410);
      console.log(
        "Scoped reads, posted search, issue delegation and membership revocation verified"
      );
    },
  };
}
