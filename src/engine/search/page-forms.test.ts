import { beforeAll, describe, expect, test } from "bun:test";
import { collectionExtension, collectionResource } from "../../forms/collection";
import { NS } from "../../model";
import { loadPageForm } from "../../wiki/pageForm";
import { scanAll } from "../../scan";
import { seed, type Access } from "../store";
import { base, idsOf, searchFixture } from "./search-fixture";

describe.skipIf(!process.env.ENGINE_TEST_DB)("Page forms on PostgreSQL", () => {
  const reader = searchFixture();
  const pub: Access = { actor: "guest", epoch: "1", scopes: ["public"] };
  const member: Access = { actor: "member", epoch: "1", scopes: ["public", "panel"] };
  const form = "cfm-report";
  const url = NS + "/Questionnaire/" + form;
  const canonical = url + "|1";
  const collection = "cfm-minutes";
  const responses = Array.from({ length: 105 }, (_, i) => "cfm-row-" + String(i).padStart(3, "0"));
  const restricted = new Set([responses[0], responses[52], responses[100]]);
  const matches = responses.filter((id) => !restricted.has(id));

  beforeAll(async () => {
    const row = (id: string, questionnaire = canonical, owner = collection, status = "completed") => ({
      scope: restricted.has(id) ? "panel" : "public",
      resource: {
        resourceType: "QuestionnaireResponse",
        id,
        questionnaire,
        status,
        identifier: { system: NS + "/identifier/cf-form-minutes", value: id },
        extension: [collectionExtension(owner)],
      },
    });
    await seed(reader.db, [
      { scope: "public", resource: { resourceType: "Questionnaire", id: form, status: "retired", url, version: "1" } },
      {
        scope: "public",
        resource: { resourceType: "Questionnaire", id: form + "-2", status: "active", url, version: "2" },
      },
      {
        scope: "public",
        resource: collectionResource({
          id: collection,
          home: "minutes",
          title: "Minutes",
          questionnaire: url + "|2",
          submit: "disabled",
          amend: "disabled",
          status: "closed",
          visibility: "readers",
        }),
      },
      row("cfm-other-version", url + "|2"),
      row("cfm-no-version", url, "unrelated"),
      row("cfm-other-form", url + "-other|1", "unrelated"),
      row("cfm-other-system", canonical, collection + "-extra"),
      row("cfm-draft", canonical, collection, "in-progress"),
      ...responses.map((id, i) => row(id, canonical, collection, i % 2 ? "amended" : "completed")),
    ]);
  });

  test("the wiki reader loads every matching response including the partial final page", async () => {
    const read = async (path: string) => {
      const response = await reader.engine.handle(new Request(base + "/" + path), pub);
      expect(response.status).toBe(200);
      return (await response.json()) as any;
    };
    const result = await loadPageForm(
      { collection: "Basic/" + collection, view: "table" },
      { read, all: (path) => scanAll(path, read) },
    );
    expect(result.responses.map((r) => r.id).sort()).toEqual(["cfm-other-version", ...matches]);
    expect(result.versions.size).toBe(2);
  });

  test("collection searches combine the home and template version", async () => {
    const query = new URLSearchParams({
      code: "form-collection",
      "collection-home": "Composition/minutes",
      "collection-questionnaire": url + "|2",
    });
    const { status, body } = await reader.req(pub, "POST", "Basic", query.toString());
    expect(status).toBe(200);
    expect(idsOf(body)).toEqual([collection]);
    query.set("collection-home", "Composition/other");
    expect(idsOf((await reader.req(pub, "POST", "Basic", query.toString())).body)).toEqual([]);
  });

  test("collection,  canonical version, status and visibility apply before total and cursor", async () => {
    const query = new URLSearchParams({
      collection: "Basic/" + collection,
      questionnaire: canonical,
      status: "completed,amended",
      _sort: "_id",
      _count: "100",
      _total: "accurate",
    });
    const delegated: Access = { ...member, actor: "delegate", only: ["QuestionnaireResponse/" + responses[0]] };
    // A delegated reader retains public access plus one specific private response.
    for (const [grant, expected] of [
      [pub, matches],
      [member, responses],
      [delegated, [responses[0], ...matches]],
    ] as const) {
      const { status, body } = await reader.req(grant, "POST", "QuestionnaireResponse", query.toString());
      expect(status).toBe(200);
      expect(body.total).toBe(expected.length);
      expect(idsOf(body)).toEqual(expected.slice(0, 100));
      const next = body.link?.find((l: any) => l.relation === "next")?.url;
      const response = await reader.engine.handle(new Request(next), grant);
      expect(response.status).toBe(200);
      expect(idsOf(await response.json())).toEqual(expected.slice(100));
    }
  });
});
