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
