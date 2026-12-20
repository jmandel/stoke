import { expect, test } from "bun:test";
import { createHmac, randomBytes } from "node:crypto";
import { EXT_AGENT, tokenToBasic, viaOf } from "../../agent/model";
import { editPolicy, reassignmentPolicy, verifiedChair } from "../../community/authority";
import { COMMUNITY, CS_LABEL, CS_STATE, EXT, SYS_ISSUE_KEY, taskToIssue } from "../../model";
import { JSON_PATCH_TYPE } from "../../patch";
import { policyResource } from "../access";
import { provisionDecisions } from "../../../scripts/engine-decision-provision";
import { decisionFixtures } from "../decisions";
import { withRuntimeRoles } from "../roles/fixture";
import { Engine, seed } from "../store";
import { validateResource } from "../wire";
import { ScopedService } from "./index";

const base = "http://localhost/fhir";
const task = "Task/feedback";

test.skipIf(!process.env.ENGINE_TEST_DB)(
  "unified PATCH and PUT Task/<id> enforce edit & reassignment policies, invariants, concurrency, and RLS on restricted issues",
  async () => {
    await withRuntimeRoles(async (owner, read, write) => {
      const { seed: resources } = await decisionFixtures();
      const issue = resources.find((r) => r.resourceType === "Task");
      const secondary = { text: "An independent editorial note.", time: "2026-11-01T09:10:00Z" };
      issue.note.push(secondary);
      issue.language = "en";
      issue.meta.tag = [{ system: "https://example.org/source", code: "retained" }];
      issue.meta.security = [{ system: "https://example.org/audience", code: "members" }];
      issue.extension = issue.extension.filter(
        (e: any) =>
          e.url !== EXT.issueSpace &&
          !(e.url === EXT.issueField && e.extension.some((v: any) => v.valueCode === "workgroup")),
      );
      issue.extension.push(
        { url: COMMUNITY.responsibleUnit, valueReference: { reference: "Organization/pc" } },
        { url: EXT.sourceAttachmentUnavailable, valueBoolean: true },
      );
      for (const r of resources) if (r.resourceType === "Practitioner") r.active = true;

      const pepper = crypto.randomUUID(),
        tracker = "Basic/tracker-fhir";
      const users = ["drew", "sam"];
      const headers = new Map<string, string>();
      const tokens = users.map((id) => {
        const secret = randomBytes(32).toString("base64url");
        headers.set(id, "Bearer jft_" + id + "." + secret);
        return tokenToBasic({
          id,
          owner: id,
          device: "scribe",
          label: "Edit test",
          scope: "issue:feedback",
          created: "2025-01-01T00:00:00Z",
          expires: "2099-01-01T00:00:00Z",
          secretHash: createHmac("sha256", pepper).update(secret).digest("base64url"),
        });
      });
      const policy = policyResource({
        scope: "restricted",
        id: "policy",
        root: tracker,
        readers: [{ kind: "group", reference: "Group/readers" }],
        managers: ["Practitioner/sam"],
      });
      const readers = {
        resourceType: "Group",
        id: "readers",
        type: "practitioner",
        actual: true,
        active: true,
        member: users.map((id) => ({ entity: { reference: "Practitioner/" + id } })),
      };
      await seed(owner, [
        ...resources.map((resource) => ({
          resource,
          scope: resource === issue || resource.id === "tracker-fhir" ? "restricted" : "public",
        })),
        { scope: "public", resource: { resourceType: "Practitioner", id: "retired", active: false } },
        { scope: "public", resource: { resourceType: "Organization", id: "pc", active: true, name: "Patient Care" } },
        { scope: "public", resource: { resourceType: "Organization", id: "oo", active: true, name: "Orders & Observations" } },
        ...[policy, readers, ...tokens].map((resource) => ({ scope: "authority", resource })),
      ]);

      const service = new ScopedService(write, base, pepper);
      const get = (path: string, practitioner?: string) =>
        service.handle(new Request(base + "/" + path), practitioner && "Practitioner/" + practitioner);
      const call = (actor: string, path: string, init: RequestInit = {}) =>
        service.handle(
          new Request(base + "/" + path, {
            ...init,
            headers: { authorization: headers.get(actor)!, ...init.headers },
          }),
        );
      const patch = (
        actor: string,
        ops: any[],
        opts: { version?: number; key?: string } = {},
      ) =>
        call(actor, task, {
          method: "PATCH",
          headers: {
            "content-type": JSON_PATCH_TYPE,
            ...(opts.version ? { "if-match": `W/"${opts.version}"` } : {}),
            ...(opts.key ? { "idempotency-key": opts.key } : {}),
          },
          body: JSON.stringify(ops),
        });

      // Legacy $populate?transition=edit-issue is retired (fails closed with 403).
      expect((await call("drew", task + "/$populate?transition=edit-issue")).status).toBe(403);

      // Without an edit policy, PATCH is refused (403).
      expect((await patch("drew", [{ op: "replace", path: "/description", value: "No policy" }], { version: 1 })).status).toBe(403);

      // Install edit policy granting Drew edit rights (delegable) + reassignment policy for Sam only.
      await seed(owner, [
        { scope: "authority", resource: editPolicy({ id: "edit", tracker, editors: ["Practitioner/drew"] }) },
        {
          scope: "authority",
          resource: reassignmentPolicy({
            id: "route",
            tracker,
            mode: "assigned-unit",
            eligible: ["Organization/pc", "Organization/oo"],
            triage: true,
            editors: ["Practitioner/sam"],
          }),
        },
        {
          scope: "authority",
          resource: verifiedChair({
            id: "chair-sam",
            practitioner: "Practitioner/sam",
            unit: "Organization/pc",
            start: "2001-01-01",
            end: "2099-12-31",
          }),
        },
      ]);

      // directOnly blocks delegated agent token for Drew, allows interactive session.
      await provisionDecisions(
        owner,
        "Practitioner/sam",
        JSON.stringify({
          resourceType: "Bundle",
          type: "transaction",
          entry: [
            {
              request: { method: "PUT", url: "Basic/edit", ifMatch: 'W/"1"' },
              resource: editPolicy({ id: "edit", tracker, editors: ["Practitioner/drew"], directOnly: true }),
            },
          ],
        }),
        false,
      );
      expect((await patch("drew", [{ op: "replace", path: "/description", value: "Delegated blocked" }], { version: 1 })).status).toBe(403);
      await provisionDecisions(
        owner,
        "Practitioner/sam",
        JSON.stringify({
          resourceType: "Bundle",
          type: "transaction",
          entry: [
            {
              request: { method: "PUT", url: "Basic/edit", ifMatch: 'W/"2"' },
              resource: editPolicy({ id: "edit", tracker, editors: ["Practitioner/drew"], directOnly: false }),
            },
          ],
        }),
        false,
      );

      // Sam has no edit permission (only routing).
      expect((await patch("sam", [{ op: "replace", path: "/description", value: "Unauthorized edit" }], { version: 1 })).status).toBe(403);

      // Invariant checks: workflow state, key, inactive owner, duplicate label, and unauthorized simultaneous unit change are refused.
      expect(
        (
          await patch("drew", [{ op: "replace", path: "/businessStatus/coding/0/code", value: "submitted" }], {
            version: 1,
          })
        ).status,
      ).toBe(403);
      expect(
        (await patch("drew", [{ op: "replace", path: "/identifier/0/value", value: "FHIR-999" }], { version: 1 })).status,
      ).toBe(403);
      expect(
        (await patch("drew", [{ op: "add", path: "/owner", value: { reference: "Practitioner/retired" } }], { version: 1 }))
          .status,
      ).toBe(422);
      expect(
        (
          await patch(
            "drew",
            [
              { op: "add", path: "/extension/-", value: { url: EXT.label, valueCoding: { system: CS_LABEL, code: "dup" } } },
              { op: "add", path: "/extension/-", value: { url: EXT.label, valueCoding: { system: CS_LABEL, code: "dup" } } },
            ],
            { version: 1 },
          )
        ).status,
      ).toBe(422);

      // Drew has edit rights, NOT reassignment rights: piggybacking responsible-unit in a detail PATCH is refused (403).
      const original = await (await call("drew", task)).json();
      const unitIdx = original.extension.findIndex((e: any) => e.url === COMMUNITY.responsibleUnit);
      expect(
        (
          await patch(
            "drew",
            [
              { op: "replace", path: "/description", value: "Piggyback" },
              {
                op: "replace",
                path: `/extension/${unitIdx}`,
                value: { url: COMMUNITY.responsibleUnit, valueReference: { reference: "Organization/oo" } },
              },
            ],
            { version: 1 },
          )
        ).status,
      ).toBe(403);

      // Valid PATCH by Drew updates summary, description, priority, assignee, labels, preserves secondary note/metadata, and stamps via+Provenance.
      const editOps = [
        { op: "test", path: "/description", value: original.description },
        { op: "replace", path: "/description", value: "Clarify time zone handling" },
        { op: "replace", path: "/note/0/text", value: "Specify a UTC offset in the example." },
        { op: "replace", path: "/priority", value: "urgent" },
        { op: "add", path: "/owner", value: { reference: "Practitioner/sam" } },
        { op: "add", path: "/extension/-", value: { url: EXT.label, valueCoding: { system: CS_LABEL, code: "example" } } },
        { op: "add", path: "/extension/-", value: { url: EXT.label, valueCoding: { system: CS_LABEL, code: "timezone" } } },
      ];
      const result = await patch("drew", editOps, { version: 1, key: "patch-1" });
      expect(result.status, await result.clone().text()).toBe(200);
      expect(result.headers.get("etag")).toBe('W/"2"');
      const edited: any = await result.json();
      validateResource(edited);
      expect(taskToIssue(edited)).toMatchObject({
        summary: "Clarify time zone handling",
        description: "Specify a UTC offset in the example.",
        assignee: "sam",
        modifiedBy: "drew",
        priority: "urgent",
        labels: ["example", "timezone"],
      });
      // Involvement index includes the editor.
      expect(edited.extension.some((e: any) => e.url === EXT.involved && e.valueReference?.reference === "Practitioner/drew")).toBe(true);
      // No-op PATCH returns 200 with unchanged ETag and does not create a spurious version or Provenance.
      const noop = await patch("drew", [{ op: "replace", path: "/description", value: "Clarify time zone handling" }], {
        version: 2,
        key: "patch-noop",
      });
      expect(noop.status).toBe(200);
      expect(noop.headers.get("etag")).toBe('W/"2"');
      expect(edited.note).toContainEqual(secondary);
      expect(edited.meta.tag).toEqual(original.meta.tag);
      expect(edited.meta.security).toEqual(original.meta.security);
      expect(edited.text.div).toContain("Specify a UTC offset in the example.");
      expect(viaOf(edited)).toEqual({ device: "scribe", label: "Edit test" });

      // Idempotent replay with same key & body returns exact saved Task; stale If-Match returns 412; failing test op returns 409.
      expect(await (await patch("drew", editOps, { version: 1, key: "patch-1" })).json()).toEqual(edited);
      expect((await patch("drew", editOps, { version: 1, key: "patch-stale" })).status).toBe(412);
      expect((await patch("drew", editOps, { key: "patch-test-fail" })).status).toBe(409);

      // Standard PUT Task/<id> requires If-Match (428 without), and works cleanly with If-Match through the exact same policy engine.
      const putCandidate = structuredClone(edited);
      putCandidate.priority = "asap";
      expect(
        (
          await call("drew", task, {
            method: "PUT",
            headers: { "content-type": "application/fhir+json" },
            body: JSON.stringify(putCandidate),
          })
        ).status,
      ).toBe(428);
      const putRes = await call("drew", task, {
        method: "PUT",
        headers: { "content-type": "application/fhir+json", "if-match": 'W/"2"', "idempotency-key": "put-1" },
        body: JSON.stringify(putCandidate),
      });
      expect(putRes.status, await putRes.clone().text()).toBe(200);
      expect(putRes.headers.get("etag")).toBe('W/"3"');
      expect((await putRes.json() as any).priority).toBe("asap");

      // Reassignment via standard PATCH by Sam (chair of pc) transfers responsible-unit without needing edit-issue policy!
      const v3 = await (await call("sam", task)).json();
      const idx3 = v3.extension.findIndex((e: any) => e.url === COMMUNITY.responsibleUnit);
      const transfer = await patch(
        "sam",
        [
          {
            op: "replace",
            path: `/extension/${idx3}`,
            value: { url: COMMUNITY.responsibleUnit, valueReference: { reference: "Organization/oo" } },
          },
        ],
        { version: 3, key: "reassign-1" },
      );
      expect(transfer.status, await transfer.clone().text()).toBe(200);
      expect(taskToIssue(await transfer.json()).placement?.responsibleUnit).toBe("oo");

      // Mixed no-op + changed batch preserves exact input order and omits Provenance entries.
      const { editTasks } = await import("../taskEdit");
      const { transaction } = await import("../commit");
      const { parsePatch } = await import("../../patch");
      const task2 = "Task/t-batch-2";
      await transaction(
        owner,
        { scope: "restricted", actor: "Practitioner/sam", base },
        {
          resourceType: "Bundle",
          type: "transaction",
          entry: [
            {
              request: { method: "PUT", url: task2 },
              resource: {
                ...v3,
                id: "t-batch-2",
                meta: { profile: [COMMUNITY.issue] },
                identifier: [{ system: SYS_ISSUE_KEY, value: "FHIR-42" }],
                description: "Second task",
              },
            },
          ],
        },
      );
      const batchRes = await editTasks(
        owner,
        {
          scope: "restricted",
          base,
          practitioner: "Practitioner/drew",
          key: "mixed-batch-1",
          authenticate: async () => ({
            principal: { actor: "Practitioner/drew", practitioner: "Practitioner/drew", epoch: "1" },
            method: "picked",
          }),
        },
        [
          {
            task,
            method: "PATCH",
            patch: parsePatch([], "application/json-patch+json"),
          },
          {
            task: task2,
            method: "PATCH",
            patch: parsePatch([{ op: "replace", path: "/description", value: "Second task edited" }], "application/json-patch+json"),
          },
        ],
      );
      expect(batchRes.entry.length).toBe(2);
      expect(batchRes.entry[0].resource.resourceType).toBe("Task");
      expect(batchRes.entry[0].resource.id).toBe(task.slice("Task/".length));
      expect(batchRes.entry[0].resource.meta.versionId).toBe("4");
      expect(batchRes.entry[1].resource.resourceType).toBe("Task");
      expect(batchRes.entry[1].resource.id).toBe("t-batch-2");
      expect(batchRes.entry[1].resource.description).toBe("Second task edited");
      expect(batchRes.entry[1].resource.meta.versionId).toBe("2");

      // Replaying the same mixed batch with the same Idempotency-Key returns BOTH entries in exact input order!
      const replayRes = await editTasks(
        owner,
        {
          scope: "restricted",
          base,
          practitioner: "Practitioner/drew",
          key: "mixed-batch-1",
          authenticate: async () => ({
            principal: { actor: "Practitioner/drew", practitioner: "Practitioner/drew", epoch: "1" },
            method: "picked",
          }),
        },
        [
          {
            task,
            method: "PATCH",
            patch: parsePatch([], "application/json-patch+json"),
          },
          {
            task: task2,
            method: "PATCH",
            patch: parsePatch([{ op: "replace", path: "/description", value: "Second task edited" }], "application/json-patch+json"),
          },
        ],
      );
      expect(replayRes.entry.length).toBe(2);
      expect(replayRes.entry[0].resource.id).toBe(task.slice("Task/".length));
      expect(replayRes.entry[0].resource.meta.versionId).toBe("4");
      expect(replayRes.entry[1].resource.id).toBe("t-batch-2");
      expect(replayRes.entry[1].resource.description).toBe("Second task edited");
      expect(replayRes.entry[1].resource.meta.versionId).toBe("2");

      // RLS isolation: anonymous reader sees 0 restricted Tasks and 0 restricted Provenances.
      expect((await get(task)).status).toBe(404);
      const engine = new Engine(read, base);
      const pubAccess = { actor: "public", epoch: "1", scopes: ["public"] };
      const privAccess = { actor: "reader", epoch: "1", scopes: ["public", "restricted"] };
      expect((await engine.search(pubAccess, "Provenance")).total).toBe(0);
      expect((await engine.search(privAccess, "Provenance")).total).toBe(4);
      expect((await engine.history(privAccess, task + "/_history")).total).toBe(4);
    });
  },
  15000,
);
