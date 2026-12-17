import { describe, expect, test } from "bun:test";
import { collectionExtension, collectionResource } from "../../forms/collection";
import { pageSubmissionSystem } from "../../forms/model";
import { verifyIndex } from "../archive";
import { TRACK_EVENT } from "../../connectathon/model";
import { generation, preCollectionGeneration, preStructuredGeneration, preTrackEventGeneration } from "../metadata";
import { searchFixture } from "../search/search-fixture";
import { NS } from "../../model";
import { idsOf } from "../search/search-fixture";
import { seed } from "../store";
import { upgradeCollections } from "./collections";

const response = {
  resourceType: "QuestionnaireResponse",
  id: "response",
  status: "completed",
  questionnaire: "https://example.org/form|2",
};
const row = (resource: any) => ({ scope: "public", resource });

describe.skipIf(!process.env.ENGINE_TEST_DB)("page collection index transition", () => {
  const f = searchFixture();
  test("dry-run, selective verified reprojection and no-op on retry", async () => {
    const { db } = f;
    await seed(db, [
      row(
        collectionResource({
          id: "collection",
          title: "Collect",
          home: "minutes",
          questionnaire: response.questionnaire,
          status: "closed",
          submit: "disabled",
          amend: "disabled",
          visibility: "readers",
        }),
      ),
      row({ ...response, extension: [collectionExtension("collection")] }),
      row({ ...response, id: "other" }),
    ]);
    await db`delete from indexed_term where code in ('collection-home','collection-questionnaire','collection')`;
    await db`update index_build set definition=${preCollectionGeneration}`;
    const [before] = await db`select stamp from index_state`;
    const plan = await db.begin("isolation level repeatable read read only", (tx) => upgradeCollections(tx));
    expect(plan).toMatchObject({
      basics: 1,
      responses: 1,
      legacySubmissions: 0,
      changed: false,
    });
    expect(await db`select stamp from index_state`).toEqual([before]);
    expect(await db.begin((tx) => upgradeCollections(tx, true))).toEqual({
      ...plan,
      changed: true,
    });
    const [after] = await db`select stamp from index_state`;
    expect(after.stamp).not.toBe(before.stamp);
    expect(await db`select definition from index_build`).toEqual([{ definition: generation }]);
    await verifyIndex(db);
    expect(await db.begin((tx) => upgradeCollections(tx, true))).toMatchObject({ changed: false });
    expect(await db`select stamp from index_state`).toEqual([after]);
  });

  test("generation 16 pages become searchable by questionnaire with page visibility", async () => {
    const page = (id: string, reference?: string) => ({
      resourceType: "Composition",
      type: { text: "Wiki page" },
      date: "2026-12-17T00:00:00Z",
      author: [{ display: "Author" }],
      ...(reference === "#page-schema"
        ? { contained: [{ resourceType: "Questionnaire", id: "page-schema", status: "active" }] }
        : {}),
      id,
      status: "final",
      title: id,
      extension: reference
        ? [
            {
              url: NS + "/StructureDefinition/structured-questionnaire",
              valueReference: { reference },
            },
          ]
        : undefined,
    });
    const db = f.db;
    await seed(db, [
      row(page("request", "Questionnaire/requests")),
      row(page("notes")),
      row(page("proposal", "#page-schema")),
      { scope: "panel", resource: page("hidden", "Questionnaire/requests") },
    ]);
    await db`delete from indexed_term where code='structured-questionnaire'`;
    await db`update index_build set definition=${preStructuredGeneration}`;
    const plan = await db.begin((tx) => upgradeCollections(tx));
    expect(plan).toMatchObject({
      pages: 3,
      basics: 0,
      responses: 0,
      changed: false,
    });
    await db.begin((tx) => upgradeCollections(tx, true));
    await verifyIndex(db);
    const pub = { actor: "guest", epoch: "1", scopes: ["public"] };
    const query = "status=final,amended&category:not=archived&structured-questionnaire";
    expect(idsOf((await f.req(pub, "GET", "Composition", query + "=Questionnaire/requests")).body)).toEqual([
      "request",
    ]);
    expect(idsOf((await f.req(pub, "GET", "Composition", query + ":missing=false&_sort=_id")).body)).toEqual([
      "proposal",
      "request",
    ]);
  });

  for (const [number, source] of [
    [15, preCollectionGeneration],
    [16, preStructuredGeneration],
    [17, preTrackEventGeneration],
  ] as const) {
    describe(`generation ${number} event tracks`, () => {
      const f = searchFixture();
      test("indexes visible tracks by event independently of page hierarchy", async () => {
        const page = (id: string, event?: string) => ({
          resourceType: "Composition",
          id,
          status: "final",
          type: { text: "Wiki page" },
          date: "2026-12-17T00:00:00Z",
          author: [{ display: "Author" }],
          title: id,
          extension: event
            ? [{ url: TRACK_EVENT, valueReference: { reference: "Composition/" + event } }]
            : [
                {
                  url: NS + "/StructureDefinition/structured-questionnaire",
                  valueReference: { reference: "Questionnaire/forms" },
                },
              ],
        });
        const { db } = f;
        await seed(db, [
          row(page("track", "event")),
          row(page("another", "other-event")),
          row(page("unrelated")),
          { scope: "panel", resource: page("hidden", "event") },
        ]);
        await db`delete from indexed_term where code='track-event'`;
        if (number < 17) await db`delete from indexed_term where code='structured-questionnaire'`;
        await db`update index_build set definition=${source}`;
        const before = await db`select key,version,body from revision order by key`;
        const plan = await db.begin("isolation level repeatable read read only", (tx) => upgradeCollections(tx));
        expect(plan).toMatchObject({ source, target: generation, pages: number < 17 ? 4 : 3, changed: false });
        expect(await db.begin((tx) => upgradeCollections(tx, true))).toEqual({ ...plan, changed: true });
        expect(await db`select key,version,body from revision order by key`).toEqual(before);
        await verifyIndex(db);
        const pub = { actor: "guest", epoch: "1", scopes: ["public"] };
        const query = "track-event=Composition/event&status=final,amended&category:not=archived&_sort=_id";
        expect(idsOf((await f.req(pub, "GET", "Composition", query)).body)).toEqual(["track"]);
        expect(
          idsOf((await f.req({ ...pub, scopes: ["public", "panel"] }, "GET", "Composition", query)).body),
        ).toEqual(["hidden", "track"]);
        expect(idsOf((await f.req(pub, "GET", "Composition", "track-event:missing=true")).body)).toEqual([
          "unrelated",
        ]);
        expect(await db.begin((tx) => upgradeCollections(tx, true))).toMatchObject({ changed: false });
      });
    });
  }

  test("an old standalone page submission requires review before publication", async () => {
    const { db } = f;
    await seed(db, [
      row({
        ...response,
        id: "old",
        identifier: { system: pageSubmissionSystem, value: "nonce" },
        subject: { reference: "Composition/minutes" },
      }),
    ]);
    await db`update index_build set definition=${preCollectionGeneration}`;
    expect(await db.begin((tx) => upgradeCollections(tx))).toMatchObject({
      legacySubmissions: 1,
    });
    await expect(db.begin((tx) => upgradeCollections(tx, true))).rejects.toThrow("legacy page submissions");
    expect(await db`select definition from index_build`).toEqual([{ definition: preCollectionGeneration }]);
    await db`update index_build set definition='unknown'`;
    await expect(db.begin((tx) => upgradeCollections(tx, true))).rejects.toThrow("Unknown");
  });
});
