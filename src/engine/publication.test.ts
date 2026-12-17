import { autoVersion, operationCoding, participantSystem } from "../provenance";
import { SQL } from "bun";
import { test, expect } from "bun:test";
import { initialize, seed } from "./store";
import { workspaceTransaction } from "./publication";
import { schedule, quarterBlock, visitResponse } from "../wiki/quarters";
import { EXT_PAGE } from "../wiki/model";

test.skipIf(!process.env.ENGINE_TEST_DB)(
  "publication pins one public schedule, rejects stale drafts and excludes private responses",
  async () => {
    const url = new URL(process.env.ENGINE_TEST_DB!);
    const admin = new SQL(url.href);
    const name = "publish_" + crypto.randomUUID().replaceAll("-", "");
    await admin.unsafe("create database " + name);
    await admin.close();
    url.pathname = "/" + name;
    const db = new SQL(url.href);
    try {
      await initialize(db);
      const session = "2026-11-02-q1";
      const q = schedule("wgm-group", "group", "Planning", [{ id: session, title: "Monday" }]);
      const block = quarterBlock(q.id!, session);
      const author = { reference: "Practitioner/chair" };
      const page = {
        resourceType: "Composition",
        id: "week",
        title: "Minutes",
        date: "2026-11-02T10:00:00Z",
        type: { text: "Minutes" },
        status: "final",
        author: [author],
        section: [
          { title: "Monday", extension: [{ url: EXT_PAGE.markdown, valueMarkdown: block + "\n\n" + block }] },
        ],
      };
      const own = await visitResponse(q, "chair", { [session]: { mark: "present" } });
      const other = await visitResponse(q, "other", { [session]: { mark: "absent" } });
      await seed(db, [
        ...[
          q,
          own,
          page,
          { ...page, id: "week-draft", status: "preliminary" },
          { resourceType: "Practitioner", id: "chair" },
        ].map((resource) => ({ scope: "public", resource })),
        { scope: "restricted", resource: other },
      ]);
      const key = "Composition/week";
      const publish = (version: number) =>
        workspaceTransaction(
          db,
          { scope: "public", actor: "chair" },
          {
            resourceType: "Bundle",
            type: "transaction",
            entry: [
              { request: { method: "PUT", url: key, ifMatch: 'W/"1"' }, resource: page },
              {
                request: { method: "POST", url: "Provenance" },
                resource: {
                  resourceType: "Provenance",
                  recorded: page.date,
                  target: [{ reference: key }],
                  agent: [{ who: author }],
                  entity: [{ role: "source", what: { reference: key + "-draft/_history/" + version } }],
                },
              },
            ],
          }
        );
      await expect(publish(2)).rejects.toThrow("shared draft changed");
      expect(await db`select 1 from outbox`).toHaveLength(0);
      await publish(1);
      const [proof] = await db`select body from revision where key like 'Provenance/%'`;
      expect(JSON.parse(proof.body).entity.map((e: any) => e.what.reference)).toEqual([
        key + "-draft/_history/1",
        "Questionnaire/" + q.id + "/_history/1",
        "QuestionnaireResponse/" + own.id + "/_history/1",
      ]);
    } finally {
      await db.close();
    }
  }
);

test.skipIf(!process.env.ENGINE_TEST_DB)(
  "publication credits only saves after the last published source or discard, including edits before a rename",
  async () => {
    const url = new URL(process.env.ENGINE_TEST_DB!);
    const dbName = "credit_" + crypto.randomUUID().replaceAll("-", "");
    const admin = new SQL(url.href);
    await admin.unsafe("create database " + dbName);
    await admin.close();
    url.pathname = "/" + dbName;
    const db = new SQL(url.href);
    try {
      await initialize(db);
      const names = ["publisher", "first", "second", "retired", "reviewer"];
      const key = "Composition/report";
      const draft = key + "-draft";
      const author = (id: string, code = "author") => ({
        who: { reference: "Practitioner/" + id },
        type: { coding: [{ system: participantSystem, code }] },
      });
      // Same timestamp for all proofs. The imported page has no publication record.
      const date = "2026-12-01T09:00:00Z";
      const page = {
        resourceType: "Composition", id: "report", title: "Report", date, status: "final",
        type: { text: "Report" }, author: [author("publisher").who],
      };
      await seed(db, [page, ...names.map(id => ({ resourceType: "Practitioner", id }))]
        .map(resource => ({ scope: "public", resource })));
      const write = (target: string, version: number, agents: string[], source?: number, discard = false) =>
        workspaceTransaction(db, { scope: "public", actor: agents[0]! }, {
          resourceType: "Bundle", type: "transaction",
          entry: [
            {
              request: { method: discard ? "DELETE" : "PUT", url: target,
                ...(version ? { ifMatch: 'W/"' + version + '"' } : {}) },
              ...(!discard ? { resource: { ...page, id: target.split("/")[1], title: agents.join(", "),
                status: target === key ? "final" : "preliminary" } } : {}),
            },
            {
              request: { method: "POST", url: "Provenance" },
              resource: {
                resourceType: "Provenance", recorded: date,
                meta: { extension: [{ url: autoVersion, valueString: "target" }] },
                activity: { coding: [operationCoding(discard ? "DELETE" : "UPDATE")] },
                target: [{ reference: target }],
                agent: [...agents.map(id => author(id)), ...(target === draft ? [author("reviewer","performer")] : [])],
                ...(source ? { entity: [{ role: "source", what: { reference: draft + "/_history/" + source } }] } : {}),
              },
            },
          ],
        });
      const publish = async (version: number, source: number) => {
        await write(key, version, ["publisher"], source);
        const [row] = await db`select p.body from revision p join term t on p.key=t.key
          where t.code='target' and t.value=${key + "/_history/" + (version+1)}`;
        return JSON.parse(row.body).agent.map((a: any) => a.who.reference);
      };
      await write(draft, 0, ["first", "second"]);
      // An after-the-fact assertion naming the revision is not a save.
      await seed(db, ["public", "restricted"].map(scope => ({
        scope,
        resource: {
          resourceType: "Provenance", id: "unrelated-" + scope, recorded: date,
          target: [{ reference: draft + "/_history/1" }], agent: [author("retired")],
        },
      })));
      await write(key, 1, ["reviewer"]); // metadata edit
      await write(draft, 1, ["first", "publisher"]);
      await expect(publish(2, 1)).rejects.toThrow("shared draft changed");
      expect(await publish(2, 2)).toEqual(["Practitioner/publisher", "Practitioner/first", "Practitioner/second"]);
      await write(draft, 2, ["second"]);
      expect(await publish(3, 3)).toEqual(["Practitioner/publisher", "Practitioner/second"]);
      await write(draft, 3, ["retired"]);
      await write(draft, 4, ["reviewer"], undefined, true);
      await write(draft, 0, ["first"]);
      expect(await publish(4, 6)).toEqual(["Practitioner/publisher", "Practitioner/first"]);
    } finally {
      await db.close();
    }
  }
);
