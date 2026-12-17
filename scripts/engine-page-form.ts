import { collectionResource, collectionExtension, responseCollection } from "../src/forms/collection";
import { strict as assert } from "node:assert";
import { restrictedResult } from "../src/spaceAdmin";
import { pageComposition } from "../src/wiki/model";
import { pageFormBlock } from "../src/wiki/pageForm";
import { NS } from "../src/model";
import { EXT_FORM, ownerOf, pageSubmissionSystem } from "../src/forms/model";

const form = {
  resourceType: "Questionnaire",
  status: "active",
  title: "Workshop feedback",
  url: NS + "/Questionnaire/workshop-feedback",
  version: "1",
  item: [{ linkId: "note", type: "string", required: true, text: "What should we improve?" }],
};
const canonical = form.url + "|1";
const archive = {
  ...form,
  id: "cfm-workshop",
  status: "retired",
  url: NS + "/Questionnaire/cfm-workshop",
  extension: [{ url: EXT_FORM.owner, valueReference: { reference: "Practitioner/drew" } }],
};
const collection = NS + "/identifier/cf-form-workshop";
const answer = {
  resourceType: "QuestionnaireResponse",
  status: "completed",
  questionnaire: canonical,
  item: [{ linkId: "note", answer: [{ valueString: "More examples" }] }],
};
const archivedAnswer = {
  ...answer,
  id: "cfm-response",
  extension: [collectionExtension("cf-form-workshop")],
  author: { reference: "Practitioner/drew" },
  questionnaire: archive.url + "|1",
  identifier: { system: collection, value: "original" },
};
const panel = {
  ...form,
  extension: archive.extension,
  id: "panel-form",
  url: NS + "/Questionnaire/panel",
  title: "Panel feedback",
};

export function pageFormSeed(mixed: boolean) {
  const base = { collection: "Basic/cf-form-workshop" };
  const page = pageComposition({
    id: "archive-workshop",
    author: "drew",
    title: "Archived workshop",
    space: "community",
    sections: [
      {
        markdown: [
          pageFormBlock({ ...base, view: "answer", preferred: "QuestionnaireResponse/" + archivedAnswer.id }),
          pageFormBlock({ ...base, view: "table", columns: ["note"] }),
          pageFormBlock({ ...base, view: "history" }),
          pageFormBlock({ ...base, view: "register" }),
          pageFormBlock({ ...base, view: "unavailable" }),
        ].join("\n\n"),
      },
    ],
  });
  return [
    { scope: "public", resource: page },
    ...["cf-form-workshop", "cf-form-workshop-other"].map((id) => ({
      scope: "public",
      resource: collectionResource({
        id,
        home: page.id,
        title: "Workshop feedback",
        questionnaire: archivedAnswer.questionnaire,
        status: "closed",
        amend: "disabled",
        submit: "disabled",
        visibility: "readers",
      }),
    })),
    {
      scope: "public",
      resource: {
        ...archivedAnswer,
        id: "cfm-second",
        identifier: { system: collection, value: "second" },
        item: [{ linkId: "note", answer: [{ valueString: "<b>Earlier start</b>" }] }],
      },
    },
    {
      scope: "public",
      resource: {
        ...archivedAnswer,
        id: "cfm-another",
        extension: [collectionExtension("cf-form-workshop-other")],
        identifier: { system: collection + "-other", value: "first" },
        item: [{ linkId: "note", answer: [{ valueString: "Other page only" }] }],
      },
    },
    { scope: "public", resource: archive },
    { scope: "public", resource: archivedAnswer },
    ...(mixed ? [{ scope: "panel", resource: panel }] : []),
  ];
}

export async function pageFormJourney(root: string, mixed: boolean) {
  const request = async (method: string, path: string, expected: number, body?: object, as = "drew", extra = {}) => {
    const response = await fetch(root + "/fhir/" + path, {
      method,
      headers: { ...(as && { "x-stoke-acting-as": as }), "content-type": "application/fhir+json", ...extra },
      body: JSON.stringify(body),
    });
    assert.equal(
      response.status,
      expected,
      response.status === expected ? undefined : method + " " + path + ": " + (await response.text()),
    );
    return response.json() as Promise<any>;
  };
  const created = await request("POST", "Questionnaire", 201, form);
  assert.equal(ownerOf(created), "drew");
  const active = await request("GET", "Questionnaire?status=active", 200);
  assert.ok(active.entry.some((e: any) => e.resource.id === created.id));
  const identifier = { system: NS + "/identifier/form-submission", value: crypto.randomUUID() };
  const receipt = "identifier=" + encodeURIComponent(identifier.system + "|" + identifier.value);
  const submit = () => ({ ...answer, identifier, author: { reference: "Practitioner/sam" } });
  const conditional = { "if-none-exist": receipt };
  const response = await request("POST", "QuestionnaireResponse", 201, submit(), "drew", conditional);
  assert.ok(response.id);
  assert.deepEqual(response.identifier, identifier);
  assert.equal(response.author.reference, "Practitioner/drew");
  assert.equal(response.questionnaire, canonical);
  await request("POST", "QuestionnaireResponse", 409, submit(), "drew", conditional);
  const recovered = await request("GET", "QuestionnaireResponse?" + receipt, 200);
  assert.deepEqual(
    recovered.entry.map((e: any) => e.resource.id),
    [response.id],
  );
  await request("POST", "QuestionnaireResponse", 401, answer, "");
  await request("POST", "QuestionnaireResponse", 422, { ...answer, questionnaire: canonical + ".0" });
  await request("POST", "QuestionnaireResponse", 422, { ...answer, questionnaire: canonical + "|2" });
  await request("POST", "QuestionnaireResponse", 403, {
    ...answer,
    identifier: { system: collection, value: "extra" },
  });
  await request("POST", "QuestionnaireResponse", 403, { ...answer, questionnaire: archivedAnswer.questionnaire });
  await request("PUT", "Questionnaire/" + archive.id, 403, { ...archive, status: "active" });
  await request("PUT", "QuestionnaireResponse/" + archivedAnswer.id, 403, { ...archivedAnswer, status: "amended" });
  await request("DELETE", "QuestionnaireResponse/" + archivedAnswer.id, 403);
  if (mixed) {
    // An ongoing collection can be filled from any page. The home limits
    // the audience and neither closing nor reopening replaces the responses.
    const id = "fc-" + crypto.randomUUID();
    const key = "Basic/" + id;
    const settings = collectionResource({
      id,
      home: "archive-workshop",
      title: "Publication requests",
      questionnaire: canonical,
      status: "open",
      amend: "author",
      submit: "signed-in-readers",
      visibility: "private",
    });
    const onlyNew = { "if-none-match": "*" };
    const versionOf = (n: number) => ({ "if-match": 'W/"' + n + '"' });
    await request("PUT", key, 201, settings, "drew", onlyNew);
    await request("PUT", key, 412, settings, "drew", onlyNew);
    for (const [version, count] of [
      [canonical, 1],
      [canonical + "1", 0],
    ] as const) {
      const found = await request(
        "GET",
        "Basic?code=form-collection&collection-home=Composition/archive-workshop&collection-questionnaire=" +
          encodeURIComponent(version),
        200,
      );
      assert.equal((found.entry ?? []).length, count);
    }
    const op = async (p: string) =>
      Object.fromEntries(
        (await request("GET", key + "/$allowed-actions", 200, undefined, p)).parameter.map((a: any) => [
          a.name,
          a.valueBoolean ?? a.valueCode,
        ]),
      );
    assert.equal((await op("drew")).manage, true);
    assert.equal((await op("sam")).manage, false);
    assert.equal((await op("")).submit, false);
    const readPool = async (p: string) =>
      (await request("GET", "QuestionnaireResponse?collection=" + key, 200, undefined, p)).entry ?? [];
    const update = async (n: number, change: object, status = 200, p = "drew") =>
      request(
        "PUT",
        key,
        status,
        {
          ...settings,
          extension: settings.extension.map((e: any) => ({ ...e, ...(change as any)[e.url.split("collection-")[1]] })),
        },
        p,
        versionOf(n),
      );
    await update(1, { status: { valueCode: "closed" } }, 403, "sam");
    const item = {
      ...answer,
      extension: [collectionExtension(id)],
      identifier: { system: pageSubmissionSystem, value: crypto.randomUUID() },
    };
    const sendItem = (expected: number, body = item) =>
      request("POST", "QuestionnaireResponse", expected, body, "sam", {
        "x-stoke-collection-version": "1",
        "if-none-exist": "identifier=" + encodeURIComponent(pageSubmissionSystem + "|" + body.identifier.value),
      });
    const receipt = await sendItem(201);
    await sendItem(409);
    const url = "QuestionnaireResponse/" + receipt.id;
    assert.equal(responseCollection(receipt), id);
    assert.equal(receipt.subject, undefined);
    for (const who of ["sam", "drew", "guest", ""]) {
      const visible = who === "sam" || who === "drew";
      assert.equal((await readPool(who)).length, visible ? 1 : 0, who + " response count");
      await request("GET", url + "/_history/1", visible ? 200 : 404, undefined, who);
      const audit = await request("GET", "Provenance?target=" + url + "/_history/1", 200, undefined, who);
      assert.equal((audit.entry ?? []).length, visible ? 1 : 0);
    }
    await update(1, { visibility: { valueCode: "readers" } }, 409);
    await update(1, { status: { valueCode: "closed" } });
    assert.equal((await op("sam")).submit, false);
    await sendItem(409, { ...item, identifier: { ...item.identifier, value: crypto.randomUUID() } });
    await request("PUT", url, 409, { ...receipt, status: "amended" }, "sam", versionOf(1));
    await update(1, {}, 412);
    await update(2, {});
    await sendItem(412, { ...item, identifier: { ...item.identifier, value: crypto.randomUUID() } });
    await request("PUT", url, 200, { ...receipt, status: "amended" }, "sam", versionOf(1));
    const where = await request("GET", "Basic/cf-form-workshop/$where-used", 200);
    assert.deepEqual(
      where.entry.map((e: any) => e.resource.id),
      ["archive-workshop"],
    );
    console.log(
      "Verified private response counts, reads, history, evidence, manager access, close, reopen and stale updates",
    );
    // Shared documents may start blank even on a form with required fields.
    // The original page governs other editors, never the copy or claimed author.
    const draft = {
      resourceType: "QuestionnaireResponse",
      status: "in-progress",
      questionnaire: canonical,
      subject: { reference: "Composition/archive-workshop" },
      identifier: { system: pageSubmissionSystem, value: crypto.randomUUID() },
    };
    const start = (body: any, as: string, code: number, headers = {}) =>
      request("POST", "QuestionnaireResponse", code, body, as, {
        "if-none-exist": "identifier=" + encodeURIComponent(pageSubmissionSystem + "|" + body.identifier.value),
        ...headers,
      });
    await start({ ...draft, subject: { reference: "Composition/panel-agenda" } }, "drew", 403);
    await start({ ...draft, status: "completed" }, "drew", 422);
    const first = await start(draft, "drew", 201);
    assert.equal(first.status, "in-progress");
    assert(!first.item);
    const docKey = "QuestionnaireResponse/" + first.id;
    const owner = "Basic/" + responseCollection(first);
    const pool = await request("GET", owner, 200);
    const doc = { ...first, author: { reference: "Practitioner/guest" }, item: answer.item };
    await request("PUT", docKey, 401, doc, "", versionOf(1));
    await request("PUT", docKey, 422, { ...doc, status: "amended" }, "sam", versionOf(1));
    await request("PUT", docKey, 428, doc, "sam");
    const next = await request("PUT", docKey, 200, doc, "sam", versionOf(1));
    assert.equal(next.author.reference, "Practitioner/sam");
    assert.equal(next.id, first.id);
    assert.equal(next.status, "in-progress");
    await request("PUT", docKey, 412, first, "drew", versionOf(1));
    assert.equal((await request("GET", docKey + "/_history/1", 200)).author.reference, "Practitioner/drew");
    assert.deepEqual((await request("GET", docKey, 200)).item, answer.item);
    const cleared = await request("PUT", docKey, 200, { ...next, item: undefined }, "drew", versionOf(2));
    assert(!cleared.item);
    await request(
      "PUT",
      owner,
      409,
      {
        ...pool,
        extension: pool.extension.map((e: any) =>
          e.url.endsWith("collection-amend") ? { ...e, valueCode: "author" } : e,
        ),
      },
      "drew",
      versionOf(1),
    );
    const registerId = "fc-" + crypto.randomUUID();
    const register = {
      id: registerId,
      title: "Group register",
      home: "archive-workshop",
      questionnaire: canonical,
      status: "open",
      amend: "editors",
      visibility: "readers",
      submit: "signed-in-readers",
    } as const;
    await request(
      "PUT",
      "Basic/" + registerId,
      422,
      collectionResource({ ...register, visibility: "private" }),
      "drew",
      onlyNew,
    );
    await request("PUT", "Basic/" + registerId, 201, collectionResource(register), "drew", onlyNew);
    const row = {
      ...draft,
      identifier: { ...draft.identifier, value: crypto.randomUUID() },
      subject: undefined,
      extension: [collectionExtension(registerId)],
    };
    await start(row, "drew", 412);
    const entry = await start(row, "drew", 201, { "x-stoke-collection-version": "1" });
    await request(
      "PUT",
      "QuestionnaireResponse/" + entry.id,
      200,
      { ...entry, item: answer.item },
      "sam",
      versionOf(1),
    );
    console.log("Partial documents, shared register, two editors, stale save, history and private-page denial passed");
    const bound = {
      ...answer,
      subject: { reference: "Composition/panel-agenda" },
      identifier: { system: pageSubmissionSystem, value: crypto.randomUUID() },
    };
    const query = "identifier=" + encodeURIComponent(pageSubmissionSystem + "|" + bound.identifier.value);
    const headers = { "if-none-exist": query };
    const send = (actor: string, status: number) =>
      request("POST", "QuestionnaireResponse", status, bound, actor, headers);
    await request("POST", "QuestionnaireResponse", 422, { ...answer, subject: bound.subject }, "drew");
    await send("sam", 404);
    const qr = await send("drew", 201);
    await send("drew", 409);
    const ref = "QuestionnaireResponse/" + qr.id;
    const check = async (person: string, visible: boolean) => {
      await request("GET", ref, visible ? 200 : 404, undefined, person);
      await request("GET", ref + "/_history/1", visible ? 200 : 404, undefined, person);
      const proof = await request("GET", "Provenance?target=" + ref + "/_history/1", 200, undefined, person);
      assert.equal((proof.entry ?? []).length, visible ? 1 : 0);
      for (const params of [
        query,
        "collection=Basic/" + responseCollection(qr),
        "questionnaire=" + encodeURIComponent(canonical),
      ]) {
        const result = await request("GET", "QuestionnaireResponse?" + params, 200, undefined, person);
        assert.equal(
          (result.entry ?? []).some((e: any) => e.resource.id === qr.id),
          visible,
        );
      }
    };
    await check("guest", true);
    await check("sam", false);
    await check("", false);
    const amend = { ...qr, status: "amended" };
    const version = { "if-match": 'W/"1"' };
    await request("PUT", ref, 403, amend, "guest", version);
    await request(
      "PUT",
      ref,
      422,
      { ...amend, subject: { reference: "Composition/archive-workshop" } },
      "drew",
      version,
    );
    await request("PUT", ref, 200, amend, "drew", version);
    await request("PUT", ref, 412, amend, "drew", version);
    await check("drew", true);
    const list = await request("GET", "Questionnaire?status=active&_elements=url,extension", 200);
    const restricted = (id: string) =>
      list.entry
        .find((e: any) => e.resource.id === id)
        .search.extension?.some((e: any) => e.url === restrictedResult && e.valueBoolean);
    assert.ok(restricted(panel.id));
    assert.ok(!restricted(created.id));
    await request("GET", "Questionnaire/" + panel.id, 404, undefined, "sam");
    await request("POST", "QuestionnaireResponse", 422, { ...answer, questionnaire: panel.url + "|1" });
    return async () => {
      await check("drew", false);
      await request("PUT", ref, 404, amend, "drew", { "if-match": 'W/"2"' });
      await check("guest", true);
      await send("drew", 404);
      console.log("Page response follows access through reads, history, search, amendments and revocation");
    };
  }
  console.log("Verified form submission, receipt recovery, version selection, archive protection and permissions");
}
