import { searchFixture } from "./search-fixture";
import { beforeAll, describe, expect, test } from "bun:test";
import { seed, type Access } from "../store";

const dsn = process.env.ENGINE_TEST_DB;

describe.skipIf(!dsn)("R4-206 URI hierarchy (:below and :above)", () => {
  const reader = searchFixture();
  const { req, matchIds } = reader;
  const publicGrant: Access = { actor: "uri-reader", epoch: "1", scopes: ["public"] };
  const allGrant: Access = { actor: "uri-admin", epoch: "1", scopes: ["public", "private"] };
  const fromTemplateExt = "https://stoke.exe.xyz/fhir/StructureDefinition/from-template";

  beforeAll(async () => {
    const doc = (id: string, location: string, source?: string) => ({
      resourceType: "DocumentReference",
      id,
      ...(source ? { meta: { source } } : {}),
      status: "current",
      content: [{ attachment: { url: location } }],
    });

    const task = (id: string, source: string) => ({
      resourceType: "Task",
      id,
      meta: { source },
      status: "requested",
      intent: "order",
    });

    const comp = (id: string, fromTemplate: string) => ({
      resourceType: "Composition",
      id,
      status: "final",
      type: { coding: [{ system: "https://stoke.exe.xyz/fhir/CodeSystem/wiki", code: "wiki-page" }] },
      date: "2026-01-01T00:00:00Z",
      author: [{ reference: "Practitioner/p1" }],
      title: id,
      extension: [{ url: fromTemplateExt, valueUri: fromTemplate }],
    });

    const q = (id: string, u: string, version?: string) => ({
      resourceType: "Questionnaire",
      id,
      status: "active",
      url: u,
      ...(version ? { version } : {}),
    });

    const lib = (id: string, u: string, version?: string) => ({
      resourceType: "Library",
      id,
      status: "active",
      type: { coding: [{ code: "logic-library" }] },
      url: u,
      ...(version ? { version } : {}),
    });

    await seed(reader.db, [
      // DocumentReference.location hierarchy fixtures
      { scope: "public", resource: doc("doc-host", "http://example.org") },
      { scope: "public", resource: doc("doc-root", "http://example.org/") },
      { scope: "public", resource: doc("doc-a", "http://example.org/a") },
      { scope: "public", resource: doc("doc-a-slash", "http://example.org/a/") },
      { scope: "public", resource: doc("doc-ab", "http://example.org/a/b") },
      { scope: "public", resource: doc("doc-abc", "http://example.org/a/b/c") },
      { scope: "public", resource: doc("doc-ab2", "http://example.org/a/b2") },
      { scope: "public", resource: doc("doc-a2", "http://example.org/a2") },
      { scope: "public", resource: doc("doc-a-query", "http://example.org/a?v=1") },
      { scope: "public", resource: doc("doc-ab-query", "http://example.org/a/b?v=1") },
      { scope: "public", resource: doc("doc-ab-frag", "http://example.org/a/b#sec") },
      { scope: "public", resource: doc("doc-x", "http://example.org/x/y") },
      { scope: "public", resource: doc("doc-evil", "http://example.org.evil/a/b") },
      { scope: "public", resource: doc("doc-port", "http://example.org:8080/a/b") },
      { scope: "public", resource: doc("doc-https", "https://example.org/a/b") },
      { scope: "public", resource: doc("doc-urn", "urn:example:a/b") },
      { scope: "private", resource: doc("doc-secret-a", "http://example.org/a") },
      { scope: "private", resource: doc("doc-secret-abc", "http://example.org/a/b/c") },

      // Resource._source hierarchy fixtures on Task
      { scope: "public", resource: task("t-root", "https://src.example.org") },
      { scope: "public", resource: task("t-app", "https://src.example.org/app") },
      { scope: "public", resource: task("t-mod", "https://src.example.org/app/mod") },
      { scope: "public", resource: task("t-mod2", "https://src.example.org/app/mod2") },
      { scope: "public", resource: task("t-app2", "https://src.example.org/app2") },
      { scope: "public", resource: task("t-evil", "https://src.example.org.evil/app/mod") },
      { scope: "public", resource: task("t-urn", "urn:oid:1.2.3.4") },
      { scope: "private", resource: task("t-secret", "https://src.example.org/app/mod/leaf") },

      // Composition.from-template fixtures (relative Stoke paths + hierarchical URLs)
      { scope: "public", resource: comp("c-rel-base", "Composition/tpl") },
      { scope: "public", resource: comp("c-rel-dir", "Composition/tpl/_history/") },
      { scope: "public", resource: comp("c-rel-v1", "Composition/tpl/_history/1") },
      { scope: "public", resource: comp("c-rel-v2", "Composition/tpl/_history/2") },
      { scope: "public", resource: comp("c-rel-other", "Composition/tpl2/_history/1") },
      { scope: "public", resource: comp("c-abs-root", "https://stoke.example/fhir/Composition/tpl") },
      { scope: "public", resource: comp("c-abs-v1", "https://stoke.example/fhir/Composition/tpl/_history/1") },
      { scope: "public", resource: comp("c-abs-other", "https://stoke.example/fhir/Composition/tpl2/_history/1") },
      { scope: "private", resource: comp("c-secret", "Composition/tpl/_history/3") },

      // Questionnaire.url & Library.url canonical definition hierarchy fixtures
      { scope: "public", resource: q("q-host", "http://example.org", "1.0") },
      { scope: "public", resource: q("q-root", "http://example.org/", "1.0") },
      { scope: "public", resource: q("q-base", "http://example.org/q", "1.0") },
      { scope: "public", resource: q("q-base-v2", "http://example.org/q", "2.0") },
      { scope: "public", resource: q("q-sub", "http://example.org/q/sub", "1.0") },
      { scope: "public", resource: q("q-deep", "http://example.org/q/sub/deep", "1.0") },
      { scope: "public", resource: q("q-sib", "http://example.org/q2", "1.0") },
      { scope: "public", resource: q("q-frag", "http://example.org/q#child", "1.0") },
      { scope: "public", resource: q("q-evil", "http://example.org.evil/q", "1.0") },
      { scope: "private", resource: q("q-secret", "http://example.org/q", "3.0") },
      { scope: "public", resource: lib("l-base", "http://example.org/lib", "1.0") },
      { scope: "public", resource: lib("l-sub", "http://example.org/lib/nested", "1.0") },
      { scope: "public", resource: lib("l-sib", "http://example.org/lib2", "1.0") },
    ]);
  });

  test("DocumentReference.location :below and :above enforce segment boundaries, trailing slash, and duality", async () => {
    // :below exact + descendants, excluding /a2, ?v=1 on /a, evil host, different scheme/port.
    expect(
      await matchIds(publicGrant, "DocumentReference", "location:below=http://example.org/a&_sort=_id")
    ).toEqual(["doc-a", "doc-a-slash", "doc-ab", "doc-ab-frag", "doc-ab-query", "doc-ab2", "doc-abc"]);

    // Trailing slash excludes exact without slash (doc-a) while keeping /a/ and descendants.
    expect(
      await matchIds(publicGrant, "DocumentReference", "location:below=http://example.org/a/&_sort=_id")
    ).toEqual(["doc-a-slash", "doc-ab", "doc-ab-frag", "doc-ab-query", "doc-ab2", "doc-abc"]);

    // Host without trailing slash includes host, host/, and all paths on that exact scheme+authority.
    expect(
      await matchIds(publicGrant, "DocumentReference", "location:below=http://example.org&_sort=_id")
    ).toEqual([
      "doc-a",
      "doc-a-query",
      "doc-a-slash",
      "doc-a2",
      "doc-ab",
      "doc-ab-frag",
      "doc-ab-query",
      "doc-ab2",
      "doc-abc",
      "doc-host",
      "doc-root",
      "doc-x",
    ]);

    // Host with trailing slash excludes doc-host (no slash) and never leaks example.org.evil or :8080 or https.
    expect(
      await matchIds(publicGrant, "DocumentReference", "location:below=http://example.org/&_sort=_id")
    ).toEqual([
      "doc-a",
      "doc-a-query",
      "doc-a-slash",
      "doc-a2",
      "doc-ab",
      "doc-ab-frag",
      "doc-ab-query",
      "doc-ab2",
      "doc-abc",
      "doc-root",
      "doc-x",
    ]);

    // :below with ?query or #fragment only matches exact URI (never treats / after query/fragment as path).
    expect(
      await matchIds(
        publicGrant,
        "DocumentReference",
        "location:below=" + encodeURIComponent("http://example.org/a?v=1") + "&_sort=_id"
      )
    ).toEqual(["doc-a-query"]);

    // :above matches exact + every '/' path ancestor up to scheme://authority, excluding siblings, descendants, query/frag.
    expect(
      await matchIds(publicGrant, "DocumentReference", "location:above=http://example.org/a/b/c&_sort=_id")
    ).toEqual(["doc-a", "doc-a-slash", "doc-ab", "doc-abc", "doc-host", "doc-root"]);

    // :above at /a/ includes /a (duality with /a:below matching /a/) and excludes /a/b.
    expect(
      await matchIds(publicGrant, "DocumentReference", "location:above=http://example.org/a/&_sort=_id")
    ).toEqual(["doc-a", "doc-a-slash", "doc-host", "doc-root"]);

    // :above at /a excludes /a/ (duality with /a/:below excluding /a).
    expect(
      await matchIds(publicGrant, "DocumentReference", "location:above=http://example.org/a&_sort=_id")
    ).toEqual(["doc-a", "doc-host", "doc-root"]);

    // :above at host root matches only exact host root (never / or partial scheme).
    expect(
      await matchIds(publicGrant, "DocumentReference", "location:above=http://example.org&_sort=_id")
    ).toEqual(["doc-host"]);

    // :above at host/ matches host/ and host.
    expect(
      await matchIds(publicGrant, "DocumentReference", "location:above=http://example.org/&_sort=_id")
    ).toEqual(["doc-host", "doc-root"]);

    // :above with query string keeps exact duality with :below (/a matches /a/b?v=1, /a/b does not).
    expect(
      await matchIds(
        publicGrant,
        "DocumentReference",
        "location:above=" + encodeURIComponent("http://example.org/a/b?v=1") + "&_sort=_id"
      )
    ).toEqual(["doc-a", "doc-a-slash", "doc-ab-query", "doc-host", "doc-root"]);

    // Comma-separated OR alternatives for both :below and :above.
    expect(
      await matchIds(
        publicGrant,
        "DocumentReference",
        "location:below=http://example.org/a/b,http://example.org/x&_sort=_id"
      )
    ).toEqual(["doc-ab", "doc-abc", "doc-x"]);
    expect(
      await matchIds(
        publicGrant,
        "DocumentReference",
        "location:above=http://example.org/a,https://example.org/a/b/c&_sort=_id"
      )
    ).toEqual(["doc-a", "doc-host", "doc-https", "doc-root"]);

    // Empty :below / :above values are ignored per R4-004 and omitted from self link.
    const emptyRes = await req(publicGrant, "GET", "DocumentReference", "location:below=&location:above=&_id=doc-a");
    expect(emptyRes.status).toBe(200);
    expect(emptyRes.body.entry.map((e: any) => e.resource.id)).toEqual(["doc-a"]);
    const selfUrl = new URL(emptyRes.body.link.find((l: any) => l.relation === "self").url);
    expect(selfUrl.searchParams.has("location:below")).toBe(false);
    expect(selfUrl.searchParams.has("location:above")).toBe(false);
  });

  test("Resource._source, Composition.from-template, and canonical definition url :above/:below", async () => {
    // Resource._source on Task
    expect(
      await matchIds(publicGrant, "Task", "_source:below=https://src.example.org/app&_sort=_id")
    ).toEqual(["t-app", "t-mod", "t-mod2"]);
    expect(
      await matchIds(publicGrant, "Task", "_source:above=https://src.example.org/app/mod/leaf&_sort=_id")
    ).toEqual(["t-app", "t-mod", "t-root"]);
    expect(
      await matchIds(allGrant, "Task", "_source:below=https://src.example.org/app/mod&_sort=_id")
    ).toEqual(["t-mod", "t-secret"]);

    // Composition.from-template preserves relative path matching AND supports hierarchical URLs & :above.
    expect(
      await matchIds(publicGrant, "Composition", "from-template:below=Composition/tpl/_history/&_sort=_id")
    ).toEqual(["c-rel-dir", "c-rel-v1", "c-rel-v2"]);
    expect(
      await matchIds(publicGrant, "Composition", "from-template:above=Composition/tpl/_history/1&_sort=_id")
    ).toEqual(["c-rel-base", "c-rel-dir", "c-rel-v1"]);
    expect(
      await matchIds(
        publicGrant,
        "Composition",
        "from-template:below=https://stoke.example/fhir/Composition/tpl&_sort=_id"
      )
    ).toEqual(["c-abs-root", "c-abs-v1"]);
    expect(
      await matchIds(
        publicGrant,
        "Composition",
        "from-template:above=https://stoke.example/fhir/Composition/tpl/_history/1&_sort=_id"
      )
    ).toEqual(["c-abs-root", "c-abs-v1"]);

    // Questionnaire.url & Library.url :above and :below (excluding #child and /q2 and evil host).
    expect(
      await matchIds(publicGrant, "Questionnaire", "url:above=http://example.org/q/sub/deep&_sort=_id")
    ).toEqual(["q-base", "q-base-v2", "q-deep", "q-host", "q-root", "q-sub"]);
    expect(
      await matchIds(publicGrant, "Questionnaire", "url:below=http://example.org/q/sub&_sort=_id")
    ).toEqual(["q-deep", "q-sub"]);
    expect(
      await matchIds(publicGrant, "Questionnaire", "url:below=http://example.org/q|1&_sort=_id")
    ).toEqual(["q-base"]);
    expect(
      await matchIds(
        publicGrant,
        "Questionnaire",
        "url:above=" + encodeURIComponent("http://example.org/q#child") + "&_sort=_id"
      )
    ).toEqual(["q-frag"]);
    expect(
      await matchIds(publicGrant, "Library", "url:above=http://example.org/lib/nested&_sort=_id")
    ).toEqual(["l-base", "l-sub"]);
  });

  test("the plan bounds expanded URI bytes across alternatives", async () => {
    const deep = "https://example.org/" + "x/".repeat(530);
    expect((await req(publicGrant, "GET", "DocumentReference", "location:above=" + deep)).status).toBe(200);
    const combined = await req(publicGrant, "POST", "DocumentReference", "location:above=" + deep + "," + deep + "y");
    expect(combined.status).toBe(422);
    expect(combined.body.issue[0].diagnostics).toContain("ancestor expansion");
  });

  test("unsupported schemes, relative paths on non-template URIs, and invalid canonical :above return 400", async () => {
    for (const [type, bad] of [
      ["DocumentReference", "location:below=urn:oid:1.2.3.4"],
      ["DocumentReference", "location:above=urn:oid:1.2.3.4"],
      ["DocumentReference", "location:below=urn:uuid:12345678-1234-1234-1234-1234567890ab"],
      ["DocumentReference", "location:above=urn:example:a/b"],
      ["DocumentReference", "location:below=oid:1.2.3"],
      ["DocumentReference", "location:above=uuid:1234"],
      ["DocumentReference", "location:below=mailto:user@example.org"],
      ["DocumentReference", "location:above=data:text/plain,hello"],
      ["DocumentReference", "location:below=http://"],
      ["DocumentReference", "location:above=http:///a/b"],
      ["DocumentReference", "location:below=a/b"],
      ["DocumentReference", "location:above=/a/b"],
      ["Task", "_source:below=urn:oid:1.2.3.4"],
      ["Task", "_source:above=urn:oid:1.2.3.4"],
      ["Task", "_source:above=relative/path"],
      ["Composition", "from-template:below=urn:example:tpl"],
      ["Composition", "from-template:above=urn:example:tpl"],
      ["Composition", "from-template:below=http://"],
      ["Questionnaire", "url:above=urn:example:q"],
      ["Questionnaire", "url:above=http://example.org/q|1.0"],
      ["Questionnaire", "url:above=q/sub"],
      ["Library", "url:above=urn:example:lib"],
      ["Task", "_profile:above=http://example.org/p"],
      ["QuestionnaireResponse", "questionnaire:above=http://example.org/q"],
      ["MeasureReport", "measure:above=http://example.org/m"],
    ]) {
      const res = await req(publicGrant, "GET", type, bad);
      expect(res.status, `${type}?${bad}`).toBe(400);
      expect(res.body.resourceType).toBe("OperationOutcome");
    }
  });

  test("RLS isolation, counts, GET/POST parity, and continuation pages", async () => {
    // Public reader never sees private docs/compositions/questionnaires in matches or counts.
    expect(
      (await req(publicGrant, "GET", "DocumentReference", "location:below=http://example.org/a&_summary=count")).body.total
    ).toBe(7);
    expect(
      (await req(allGrant, "GET", "DocumentReference", "location:below=http://example.org/a&_summary=count")).body.total
    ).toBe(9);
    expect(
      await matchIds(allGrant, "DocumentReference", "location:above=http://example.org/a/b/c&_sort=_id")
    ).toEqual(["doc-a", "doc-a-slash", "doc-ab", "doc-abc", "doc-host", "doc-root", "doc-secret-a", "doc-secret-abc"]);
    expect(
      await matchIds(publicGrant, "Composition", "from-template:below=Composition/tpl/_history/&_sort=_id")
    ).not.toContain("c-secret");
    expect(
      await matchIds(allGrant, "Composition", "from-template:below=Composition/tpl/_history/&_sort=_id")
    ).toContain("c-secret");
    expect(
      await matchIds(publicGrant, "Questionnaire", "url:above=http://example.org/q/sub&_sort=_id")
    ).not.toContain("q-secret");
    expect(
      await matchIds(allGrant, "Questionnaire", "url:above=http://example.org/q/sub&_sort=_id")
    ).toContain("q-secret");

    // GET vs POST parity and multi-page cursor pagination on :above.
    const query = "location:above=http://example.org/a/b/c&_sort=_id&_count=2";
    const getP1 = await req(publicGrant, "GET", "DocumentReference", query);
    const postP1 = await req(publicGrant, "POST", "DocumentReference", query);
    expect(getP1.status).toBe(200);
    expect(postP1.status).toBe(200);
    expect(getP1.body.total).toBe(6);
    expect(postP1.body.total).toBe(6);
    expect(postP1.body.entry.map((e: any) => e.resource.id)).toEqual(
      getP1.body.entry.map((e: any) => e.resource.id)
    );
    const selfUrl = new URL(getP1.body.link.find((l: any) => l.relation === "self").url);
    expect(selfUrl.searchParams.get("location:above")).toBe("http://example.org/a/b/c");

    const seen: string[] = [];
    let current = getP1.body;
    for (let i = 0; i < 4; i++) {
      seen.push(...(current.entry ?? []).map((e: any) => e.resource.id));
      const next = current.link?.find((l: any) => l.relation === "next")?.url;
      if (!next) break;
      const nextRes = await reader.engine.handle(new Request(next), publicGrant);
      expect(nextRes.status).toBe(200);
      current = await nextRes.json();
    }
    expect(seen).toEqual(["doc-a", "doc-a-slash", "doc-ab", "doc-abc", "doc-host", "doc-root"]);
  });
});
