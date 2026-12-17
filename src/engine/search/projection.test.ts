import { beforeAll, describe, expect, test } from "bun:test";
import { searchFixture, base } from "./search-fixture";
import { seed } from "../store";
import { transaction } from "../commit";
import { validateResource } from "../wire";
import { digestUrl } from "../blobs/pointer";

const reader = { actor: "reader", epoch: "1", scopes: ["public"] };
const narrative = { status: "generated", div: '<div xmlns="http://www.w3.org/1999/xhtml">Minutes</div>' };
const page = {
  resourceType: "Composition",
  id: "page",
  status: "final",
  title: "Original",
  type: { text: "Minutes" },
  author: [{ reference: "Practitioner/p" }],
  date: "2026-01-01T00:00:00Z",
  text: narrative,
  section: [{ title: "Body", text: narrative }],
};
const obs = {
  resourceType: "Observation",
  id: "o",
  status: "final",
  code: { text: "Screening" },
  text: narrative,
  component: [
    {
      code: { text: "Component" },
      valueString: "yes",
      interpretation: [{ text: "omit" }],
      _valueString: { extension: [{ url: "urn:test", valueString: "shadow" }] },
    },
  ],
  valueBoolean: false,
  note: [{ text: "note" }],
};
function subset(resource: any) {
  validateResource(resource);
  expect(resource.meta.tag.filter((t: any) => t.code === "SUBSETTED")).toHaveLength(1);
}

describe.skipIf(!process.env.ENGINE_TEST_DB)("R4-216 and R4-217 shared read and search projections", () => {
  const f = searchFixture();
  beforeAll(async () => {
    await seed(f.db, [
      { scope: "public", resource: page },
      {
        scope: "public",
        resource: {
          ...page,
          id: "local",
          author: [{ reference: "#p" }],
          contained: [
            {
              resourceType: "Practitioner",
              id: "p",
              name: [{ family: "Family" }],
              identifier: [{ assigner: { reference: "#org" } }],
            },
            { resourceType: "Organization", id: "org", name: "Needed" },
            { resourceType: "Organization", id: "extra", name: "Omit" },
          ],
        },
      },
      { scope: "private", resource: { ...page, id: "hidden" } },
      {
        scope: "public",
        resource: { resourceType: "Practitioner", id: "p", name: [{ family: "Family" }], text: narrative },
      },
      { scope: "public", resource: obs },
      {
        scope: "public",
        resource: {
          resourceType: "Patient",
          id: "patient",
          active: false,
          name: [{ family: "Family" }],
          text: narrative,
          modifierExtension: [{ url: "urn:mod", valueBoolean: true }],
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "Binary",
          id: "file",
          contentType: "application/pdf",
          _data: { extension: [{ url: digestUrl, valueString: "a".repeat(64) }] },
        },
      },
    ]);
  });
  test("read, vread and both search transports agree including nested choices and modifiers", async () => {
    for (const mode of ["true", "text", "data", "false"]) {
      const query = "_summary=" + mode;
      const { body, status, headers } = await f.req(reader, "GET", "Observation/o", query);
      expect(status).toBe(200);
      expect(headers.get("etag")).toBe('W/"1"');
      if (mode === "false") expect(body.meta.tag).toBeUndefined();
      else subset(body);
      expect(body.status).toBe("final");
      expect(body.code).toEqual(obs.code);
      expect(!!body.text).toBe(mode === "text" || mode === "false");
      expect(!!body.note).toBe(mode === "data" || mode === "false");
      if (mode === "text") expect(body.component).toBeUndefined();
      else {
        expect(body.valueBoolean).toBe(false);
        expect(body.component[0]._valueString).toEqual(obs.component[0]._valueString);
        expect(!!body.component[0].interpretation).toBe(mode !== "true");
      }
      expect((await f.req(reader, "GET", "Observation/o/_history/1", query)).body).toEqual(body);
      for (const method of ["GET", "POST"] as const)
        expect((await f.req(reader, method, "Observation", query)).body.entry[0].resource).toEqual(body);
    }
    const { body } = await f.req(reader, "GET", "Patient/patient", "_summary=text");
    subset(body);
    expect(body.active).toBe(false);
    expect(body.modifierExtension[0].valueBoolean).toBeTrue();
    expect(body.name).toBeUndefined();
  });
  test("list union, unrequested fields and transitive contained references under reader grants", async () => {
    const query = "_elements=value&_elements=component,value";
    const { body } = await f.req(reader, "GET", "Observation/o", query);
    subset(body);
    expect(body.valueBoolean).toBe(false);
    expect(body.component).toEqual(obs.component);
    expect(body.note).toBeUndefined();
    expect((await f.req(reader, "POST", "Observation", query)).body.entry[0].resource).toEqual(body);
    for (const q of ["_elements=title", "_summary=true", "_summary=text"]) {
      const single = (await f.req(reader, "GET", "Composition/local", q)).body;
      subset(single);
      expect(single.contained.map((c: any) => c.id)).toEqual(["p", "org"]);
      expect(single.section).toBeUndefined();
      expect((await f.req(reader, "GET", "Composition", "_id=local&" + q)).body.entry[0].resource).toEqual(
        single
      );
      expect((await f.req(reader, "GET", "Composition/hidden", q)).status).toBe(404);
      const delegated = { ...reader, scopes: ["public", "private"], only: ["Composition/page"] };
      expect((await f.req(delegated, "GET", "Composition/local", q)).status).toBe(200);
      expect((await f.req(delegated, "GET", "Composition/hidden", q)).status).toBe(404);
      expect(
        (await f.req({ ...delegated, only: ["Composition/hidden"] }, "GET", "Composition/hidden", q)).status
      ).toBe(200);
    }
  });
  test("continuation carries projection and includes follow their own type's summary", async () => {
    const { body } = await f.req(
      reader,
      "GET",
      "Composition",
      "_sort=_id&_count=1&_summary=true&_include=Composition:author"
    );
    expect(body.total).toBe(2);
    const next = body.link.find((x: any) => x.relation === "next").url;
    const resumed: any = await (await f.engine.handle(new Request(next), reader)).json();
    expect(resumed.entry.map((e: any) => e.resource.id)).toEqual(["page", "p"]);
    for (const { resource } of resumed.entry) {
      subset(resource);
      expect(resource.text).toBeUndefined();
      expect(resource.section).toBeUndefined();
    }
    expect(resumed.entry[1].resource.name).toEqual([{ family: "Family" }]);
  });
  test("explicit attachment content retains only local Binary targets on reads and searches", async () => {
    const file = { resourceType: "Binary", id: "file", contentType: "text/plain", data: btoa("bytes") };
    const resource = {
      resourceType: "DocumentReference", id: "local-file", status: "current",
      content: [
        { attachment: { url: "#file", title: "#unused", extension: [{ url: "#unused", valueString: "#unused" }] } },
        { attachment: { url: "https://example.org/files#unused" } },
        { attachment: { url: "#person" } },
      ],
      contained: [file, { ...file, id: "unused" }, { resourceType: "Practitioner", id: "person" }],
    };
    await seed(f.db, [{ scope: "public", resource }]);
    const path = "DocumentReference/local-file";
    for (const query of ["_elements=content", "_elements=DocumentReference.content"]) {
      const { body, status } = await f.req(reader, "GET", path, query);
      expect(status).toBe(200);
      subset(body);
      expect(body.contained).toEqual([file]);
      expect((await f.req(reader, "GET", path + "/_history/1", query)).body).toEqual(body);
      for (const method of ["GET", "POST"] as const)
        expect((await f.req(reader, method, "DocumentReference", "_id=local-file&" + query)).body.entry[0].resource).toEqual(body);
    }
    for (const query of ["_elements=status", "_summary=true", "_summary=text"]) {
      const { body, status } = await f.req(reader, "GET", path, query);
      expect(status).toBe(200);
      expect(body.contained).toBeUndefined();
    }
  });
  test("projected Binary uses FHIR JSON and skips blob retrieval when omitted", async () => {
    for (const query of ["_summary=true", "_summary=text", "_elements=contentType"]) {
      const { status, body } = await f.req(reader, "GET", "Binary/file", query);
      expect(status).toBe(200);
      subset(body);
      expect(body.contentType).toBe("application/pdf");
      expect(body._data).toBeUndefined();
      expect(body.data).toBeUndefined();
    }
    expect((await f.req(reader, "GET", "Binary/file", "_elements=data")).status).toBe(503);
    expect(
      (
        await f.engine.handle(
          new Request(base + "/Binary/file?_summary=true", { headers: { accept: "application/pdf" } }),
          reader
        )
      ).status
    ).toBe(406);
  });
  test("refuses combinations that would silently drop constraints", async () => {
    for (const query of [
      "_summary=count",
      "_elements=Task.status",
      "_summary=true&_summary=false",
      "_elements=name,,id",
      "_elements=name&_summary=data",
      "_count=1",
    ])
      expect((await f.req(reader, "GET", "Patient/patient", query)).status, query).toBe(400);
    for (const query of [
      "_summary=text&_revinclude=Task:owner",
      "_summary=text&_include:iterate=Composition:author",
      "_summary=true&_elements=id",
      "_elements=id&_elements=",
    ])
      expect((await f.req(reader, "POST", "Composition", query)).status, query).toBe(400);
  });
  test("a projected replacement cannot erase omitted fields even with the right version", async () => {
    const { body } = await f.req(reader, "GET", "Observation/o", "_elements=code");
    const entry = [{ request: { method: "PUT", url: "Observation/o", ifMatch: 'W/"1"' }, resource: body }];
    await expect(
      transaction(
        f.db,
        { scope: "public", actor: "editor" },
        { resourceType: "Bundle", type: "transaction", entry }
      )
    ).rejects.toMatchObject({ status: 422 });
    const full = await f.engine.read(reader, "Observation/o");
    expect(full.note).toEqual(obs.note);
    expect(full.meta.versionId).toBe("1");
  });

  test("older revisions and batch reads use the requested version after a page edit", async () => {
    await transaction(
      f.db,
      { scope: "public", actor: "editor" },
      {
        resourceType: "Bundle",
        type: "transaction",
        entry: [
          {
            request: { method: "PUT", url: "Composition/page", ifMatch: 'W/"1"' },
            resource: { ...page, title: "Updated" },
          },
        ],
      }
    );
    const entry = [
      "Composition/page/_history/1?_elements=title",
      "Composition/page?_elements=title",
      "Composition/hidden?_summary=true",
    ].map((url) => ({ request: { method: "GET", url } }));
    const response = await f.engine.handle(
      new Request(base, {
        method: "POST",
        headers: { "content-type": "application/fhir+json" },
        body: JSON.stringify({ resourceType: "Bundle", type: "batch", entry }),
      }),
      reader
    );
    expect(response.status).toBe(200);
    const bundle: any = await response.json();
    expect(bundle.entry.map((e: any) => e.resource?.title)).toEqual(["Original", "Updated", undefined]);
    expect(bundle.entry[2].response.status).toBe("404");
    for (const e of bundle.entry.slice(0, 2)) {
      subset(e.resource);
      expect(e.resource.section).toBeUndefined();
    }
  });
});
