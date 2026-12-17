import { expect, test } from "bun:test";
import { CREDITED_AUTHOR, commentPeople, commToComment, involvedOf } from "../../model";
import { policyResource } from "../access";
import { transaction } from "../commit";
import { decisionFixtures } from "../decisions";
import { withRuntimeRoles } from "../roles/fixture";
import { seed } from "../store";
import { ScopedService } from "./index";

const base = "http://localhost/fhir";
const drew = "Practitioner/drew",
  sam = "Practitioner/sam";
const task = "Task/feedback";
test.skipIf(!process.env.ENGINE_TEST_DB)(
  "comments inherit issue visibility and authorship through edits, retries and revocation",
  async () => {
    await withRuntimeRoles(async (owner, _read, write) => {
      const { seed: resources } = await decisionFixtures();
      for (const r of resources)
        if (r.resourceType === "Practitioner") r.active = true;
      const visibility = policyResource({
        scope: "restricted",
        id: "visibility",
        root: "Basic/tracker-fhir",
        managers: [sam],
        readers: [
          { kind: "person", reference: drew },
          { kind: "person", reference: sam },
        ],
      });
      const issue = resources.find((r) => r.id === "feedback")!;
      issue.meta.tag = [{ system: "https://example.org/labels", code: "keep" }];
      await seed(owner, [
        ...[
          ...resources.filter((r) => r.resourceType !== "Group"),
          {
            resourceType: "Group",
            id: "community",
            type: "person",
            actual: true,
          },
          { ...issue, id: "other" },
        ].map((resource) => ({
          resource,
          scope:
            resource.resourceType === "Task" || resource.id === "tracker-fhir"
              ? "restricted"
              : "public",
        })),
        { resource: visibility, scope: "authority" },
      ]);
      const service = new ScopedService(write, base, crypto.randomUUID());
      const get = (path: string, who?: string) =>
        service.handle(new Request(base + "/" + path), who);
      const send = (
        who?: string,
        body: any = comment,
        version?: number,
        key?: string
      ) =>
        service.handle(
          new Request(
            base + "/Communication" + (body.id ? "/" + body.id : ""),
            {
              method: body.id ? "PUT" : "POST",
              headers: {
                "content-type": "application/fhir+json",
                ...(key && { "idempotency-key": key }),
                ...(version && { "if-match": 'W/"' + version + '"' }),
              },
              body: JSON.stringify(body),
            }
          ),
          who
        );
      const comment = {
        resourceType: "Communication",
        status: "completed",
        partOf: [{ reference: task }],
        recipient: [{ reference: sam }],
        payload: [{ contentString: "Initial" }],
      };
      expect((await send()).status).toBe(401);
      expect(
        (await send(drew, { ...comment, sender: { reference: sam } })).status
      ).toBe(422);
      const post = () => send(drew, comment, undefined, "retry");
      const [a, b] = await Promise.all([post(), post()]);
      expect([a.status, b.status]).toEqual([201, 201]);
      const saved = await a.json();
      expect(await b.json()).toEqual(saved);
      const ref = "Communication/" + saved.id;
      expect((await get(ref)).status).toBe(404);
      expect(await (await get(ref, sam)).json()).toEqual(saved);
      expect(saved.sender.reference).toBe(drew);
      const current = await (await get(task, sam)).json();
      expect(current.meta.tag).toEqual(issue.meta.tag);
      expect(involvedOf(current)).toEqual(
        expect.arrayContaining(["drew", "sam"])
      );
      const edit = { ...saved, payload: [{ contentString: "Revised" }] };
      expect((await send(drew, edit)).status).toBe(428);
      expect(
        (await send(sam, { ...edit, sender: { reference: sam } }, 1)).status
      ).toBe(403);
      expect(
        (
          await send(
            drew,
            { ...edit, partOf: [{ reference: "Task/other" }] },
            1
          )
        ).status
      ).toBe(404);
      const res = await send(drew, edit, 1);
      expect(res.status).toBe(200);
      const updated = await res.json();
      expect(updated.sent).toBe(saved.sent);
      expect(updated.payload).toEqual(edit.payload);
      expect(updated.meta.versionId).toBe("2");
      expect((await send(drew, edit, 1)).status).toBe(412);
      const rows =
        await owner`select key,scope,version,body from revision where key like 'Communication/%' or key like 'Provenance/%'`;
      expect(rows.filter((r: any) => r.key === ref)).toHaveLength(2);
      expect(
        rows.filter((r: any) => r.key.startsWith("Communication/"))
      ).toHaveLength(2);
      for (const version of [1, 2]) {
        const proofs = rows.filter(
          (r: any) =>
            r.key.startsWith("Provenance/") &&
            JSON.parse(r.body).target[0].reference ===
              ref + "/_history/" + version
        );
        expect(proofs).toHaveLength(1);
        expect(JSON.parse(proofs[0].body).agent[0].who.reference).toBe(drew);
        expect(proofs[0].scope).toBe("restricted");
      }
      // Only the importer can supply a corrected byline. Editing the
      // comment cannot grant the credited person control or erase credit.
      const extension = [{ url: CREDITED_AUTHOR, valueReference: { reference: sam } }];
      expect((await send(drew, { ...comment, extension })).status).toBe(422);
      const imported = {
        resourceType: "Communication", id: "imported", status: "completed",
        partOf: [{ reference: task }], payload: comment.payload,
        sender: { reference: drew }, extension,
      };
      await transaction(owner, { actor: "fixture", scope: "restricted" }, {
        resourceType: "Bundle", type: "transaction",
        entry: [{ request: { method: "PUT", url: "Communication/imported" }, resource: imported }],
      });
      const initial = await (await get("Communication/imported", sam)).json();
      expect(commToComment(initial)).toMatchObject({ author: "sam", sender: "drew" });
      expect(commentPeople(initial)).toEqual(["drew"]);
      const amend = { ...imported, extension: undefined, payload: edit.payload };
      expect((await send(sam, { ...amend, sender: { reference: sam } }, 1)).status).toBe(403);
      const accepted = await send(drew, amend, 1);
      expect(accepted.status).toBe(200);
      const retained = await accepted.json();
      expect(retained.extension).toEqual(extension);
      expect(commToComment(retained)).toMatchObject({ author: "sam", sender: "drew" });
      expect(commentPeople(retained)).toEqual(["drew"]);
      await transaction(
        owner,
        { actor: "fixture", scope: "authority" },
        {
          resourceType: "Bundle",
          type: "transaction",
          entry: [{ request: { method: "DELETE", url: "Basic/visibility" } }],
        }
      );
      expect((await post()).status).toBe(404);
      expect((await get(ref, drew)).status).toBe(404);
    }, 4);
  }
);
