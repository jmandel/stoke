import { SQL } from "bun";
import { expect, test } from "bun:test";
import {
  autoVersion,
  operationCoding,
  participantSystem,
  type Operation,
} from "../provenance";
import { workspaceTransaction } from "./publication";
import { Engine, initialize, seed } from "./store";

const endpoint = process.env.ENGINE_TEST_DB;
test.skipIf(!endpoint)(
  "workspace evidence follows committed revisions, including derived deletions",
  async () => {
    const url = new URL(endpoint!);
    const name = "evidence_" + crypto.randomUUID().replaceAll("-", "");
    const admin = new SQL(url.href);
    await admin.unsafe("create database " + name);
    url.pathname = "/" + name;
    const db = new SQL(url.href);
    try {
      await initialize(db);
      await seed(db, [
        {
          scope: "public",
          resource: { resourceType: "Practitioner", id: "p" },
        },
        {
          scope: "public",
          resource: { resourceType: "Device", id: "agent", status: "active" },
        },
      ]);
      const engine = new Engine(db, "http://localhost/fhir");
      const who = { reference: "Practitioner/p" };
      const task = "Task/work";
      const child = "QuestionnaireResponse/decision";
      const command = (...entry: any[]) =>
        workspaceTransaction(
          db,
          { scope: "private", actor: "synthetic-proxy" },
          {
            resourceType: "Bundle",
            type: "transaction",
            entry,
          },
        );
      const proof = (target: string, activity: Operation) => ({
        request: { method: "POST", url: "Provenance" },
        resource: {
          resourceType: "Provenance",
          meta: { extension: [{ url: autoVersion, valueString: "target" }] },
          recorded: new Date().toISOString(),
          target: [{ reference: target }],
          activity: { coding: [operationCoding(activity)] },
          agent: [
            {
              type: { coding: [{ system: participantSystem, code: "author" }] },
              who,
            },
            { who: { reference: "Device/agent" }, onBehalfOf: who },
          ],
        },
      });
      const put = {
        request: { method: "PUT", url: task },
        resource: {
          resourceType: "Task",
          id: "work",
          status: "requested",
          intent: "order",
        },
      };
      const remove = (url: string, version: number) => ({
        request: { method: "DELETE", url, ifMatch: `W/"${version}"` },
      });
      // Deliberately stale preflight assumptions in both directions.
      await command(put, proof(task, "UPDATE"));
      await command(
        put,
        proof(task, "CREATE"),
        {
          request: { method: "PUT", url: child },
          resource: {
            resourceType: "QuestionnaireResponse",
            id: "decision",
            status: "completed",
            subject: { reference: task },
          },
        },
        proof(child, "CREATE"),
      );
      const visible = async (query: string, scopes = ["private"]) =>
        (
          await engine.search(
            { actor: "reader", epoch: "1", scopes },
            "Provenance?" + query,
          )
        ).entry.map((e: any) => e.resource);
      await expect(
        command(remove(task, 1), proof(task, "DELETE")),
      ).rejects.toMatchObject({ status: 412 });
      await expect(
        command(remove(task, 2), proof(task, "DELETE")),
      ).rejects.toMatchObject({ status: 409 });
      await expect(
        command(remove(task, 2), proof(task, "UPDATE")),
      ).rejects.toMatchObject({ status: 422 });
      expect(await visible("agent=Practitioner/p")).toHaveLength(3);
      const drop = () =>
        command(
          remove(task, 2),
          remove(child, 1),
          proof(task, "DELETE"),
          proof(child, "DELETE"),
        );
      await drop();
      await expect(drop()).rejects.toMatchObject({ status: 412 });
      expect(await visible("agent=Practitioner/p", ["public"])).toEqual([]);
      expect(await visible("target=" + task, ["public"])).toEqual([]);
      expect(await visible("agent=Device/agent")).toHaveLength(5);
      const evidence = async (key: string) =>
        (await visible("target=" + key))
          .map((r: any) =>
            [
              r.target[0].reference,
              r.activity.coding[0].code,
              r.agent[0].who.reference,
              r.agent[1].onBehalfOf.reference,
            ].join(" "),
          )
          .sort();
      expect(await evidence(child)).toEqual(
        ["CREATE", "DELETE"].map(
          (a) => child + "/_history/1 " + a + " Practitioner/p Practitioner/p",
        ),
      );
      await command(put, proof(task, "UPDATE"));
      expect(await evidence(task)).toEqual(
        ["1 CREATE", "2 DELETE", "2 UPDATE", "4 CREATE"].map(
          (a) => task + "/_history/" + a + " Practitioner/p Practitioner/p",
        ),
      );
      expect(
        await db`select version from revision where key=${task} and body is null`,
      ).toEqual([{ version: 3 }]);
    } finally {
      await db.close();
      await admin.unsafe("drop database " + name + " with (force)");
      await admin.close();
    }
  },
);
