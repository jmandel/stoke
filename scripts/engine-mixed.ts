import { strict as assert } from "node:assert";
import { createHmac, randomBytes } from "node:crypto";
import type { SQL } from "bun";
import { tokenToBasic, TOKEN_PREFIX } from "../src/agent/model";
import { authorityScope, policyResource } from "../src/engine/access";
import { transaction } from "../src/engine/commit";
import { workbenchSeed } from "./engine-workbench";

export function mixedFixture(seed: any[], pepper: string) {
  workbenchSeed(seed);
  seed.push({
    resourceType: "Practitioner",
    id: "steward",
    name: [{ text: "Policy Steward" }],
  });
  const secret = randomBytes(32).toString("base64url");
  const token = tokenToBasic({
    id: "delegate",
    owner: "drew",
    device: "scribe",
    label: "Issue delegate",
    scope: "issue:work-cda-1",
    created: "2026-01-01T00:00:00Z",
    expires: "2099-01-01T00:00:00Z",
    secretHash: createHmac("sha256", pepper).update(secret).digest("base64url"),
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
      ...[rule, token, group(true)].map((resource) => ({
        resource,
        scope: authorityScope,
      })),
    ],
    async check(root: string, db: SQL, change: any) {
      const agent = {
        authorization: "Bearer " + TOKEN_PREFIX + "delegate." + secret,
      };
      const drew = { "x-stoke-acting-as": "drew" };
      const sam = { "x-stoke-acting-as": "sam" };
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
      assert.equal((await get("Basic/delegate", drew)).status, 404);
      assert.equal((await get("Basic/tracker-cda", drew)).status, 200);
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
      const submit = (preview = false) =>
        fetch(
          base + task + (preview ? "/$validate-transition" : "/$transition"),
          {
            method: "POST",
            headers: {
              ...drew,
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
      const decision = await submit();
      assert.equal(decision.status, 200, await decision.clone().text());
      assert.equal(decision.headers.get("etag"), 'W/"2"');
      assert.equal((await submit()).headers.get("etag"), 'W/"2"');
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
      assert.equal((await submit()).status, 404);
      assert.equal((await get(task, agent)).status, 404);
      assert.equal((await fetch(cursor, { headers: drew })).status, 410);
      console.log(
        "Scoped reads, posted search, issue delegation and membership revocation verified"
      );
    },
  };
}
