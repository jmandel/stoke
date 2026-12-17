import { searchFixture } from "./search-fixture";
import { beforeAll, describe, expect, test } from "bun:test";
import { transaction } from "../commit";
import { seed, type Access } from "../store";

const dsn = process.env.ENGINE_TEST_DB;

describe.skipIf(!dsn)("R4-207 Canonical version search", () => {
  const reader = searchFixture();
  const { req, matchIds } = reader;
  const publicGrant: Access = { actor: "canon-reader", epoch: "1", scopes: ["public"] };
  const allGrant: Access = {
    actor: "canon-admin",
    epoch: "1",
    scopes: ["public", "private"],
  };
  const delegatedGrant: Access = {
    actor: "canon-delegated",
    epoch: "1",
    scopes: ["public", "private"],
    only: ["Questionnaire/q-secret-10"],
  };
  const writer = { actor: "canon-writer", scope: "public" };

  beforeAll(async () => {
    const q = (id: string, u?: string, version?: string) => ({
      resourceType: "Questionnaire",
      id,
      status: "active",
      ...(u !== undefined ? { url: u } : {}),
      ...(version !== undefined ? { version } : {}),
    });
    const lib = (id: string, u?: string, version?: string) => ({
      resourceType: "Library",
      id,
      status: "active",
      type: { coding: [{ code: "logic-library" }] },
      ...(u !== undefined ? { url: u } : {}),
      ...(version !== undefined ? { version } : {}),
    });

    await seed(reader.db, [
      // Questionnaire fixtures: exact, version-prefix, boundary, unversioned, subpath, sibling,
      // fragment (#child), mixed-case URL & business version, escaped pipe, missing url, and private.
      { scope: "public", resource: q("q-v1", "http://example.org/q", "1") },
      { scope: "public", resource: q("q-v10", "http://example.org/q", "1.0") },
      { scope: "public", resource: q("q-v100", "http://example.org/q", "1.0.0") },
      { scope: "public", resource: q("q-v101", "http://example.org/q", "1.01") },
      { scope: "public", resource: q("q-v123", "http://example.org/q", "1.2.3") },
      { scope: "public", resource: q("q-v10-draft", "http://example.org/q", "1.0.1-draft") },
      { scope: "public", resource: q("q-v10x", "http://example.org/q", "10") },
      { scope: "public", resource: q("q-v20", "http://example.org/q", "2.0") },
      { scope: "public", resource: q("q-unver", "http://example.org/q") },
      { scope: "public", resource: q("q-sub", "http://example.org/q/sub", "1.0") },
      { scope: "public", resource: q("q-sib", "http://example.org/q2", "1.0") },
      { scope: "public", resource: q("q-evil", "http://example.org.evil/q", "1.0") },
      { scope: "public", resource: q("q-no-url", undefined, "1.0") },
      { scope: "public", resource: q("q-frag-10", "http://example.org/q#child", "1.0") },
      { scope: "public", resource: q("q-frag-12", "http://example.org/q#child", "1.2") },
      { scope: "public", resource: q("q-frag-unver", "http://example.org/q#child") },
      { scope: "public", resource: q("q-case-upper", "http://example.org/q", "1.0-Beta") },
      { scope: "public", resource: q("q-case-lower", "http://example.org/q", "1.0-beta") },
      { scope: "public", resource: q("q-url-upper", "http://example.org/Q", "1.0") },
      { scope: "public", resource: q("q-esc-url", "http://example.org/q|lit", "1.0") },
      { scope: "public", resource: q("q-esc-ver", "http://example.org/q-esc", "1|a") },
      { scope: "private", resource: q("q-secret-10", "http://example.org/q", "1.0") },
      { scope: "private", resource: q("q-secret-12", "http://example.org/q", "1.2.3") },

      // Library fixtures (hierarchical http, urn, subpath, and private)
      { scope: "public", resource: lib("lib-v1", "http://example.org/lib", "1") },
      { scope: "public", resource: lib("lib-v10", "http://example.org/lib", "1.0") },
      { scope: "public", resource: lib("lib-v123", "http://example.org/lib", "1.2.3") },
      { scope: "public", resource: lib("lib-v10x", "http://example.org/lib", "10.0") },
      { scope: "public", resource: lib("lib-unver", "http://example.org/lib") },
      { scope: "public", resource: lib("lib-sub", "http://example.org/lib/nested", "1.0") },
      { scope: "public", resource: lib("lib-urn-10", "urn:example:lib", "1.0") },
      { scope: "public", resource: lib("lib-urn-10x", "urn:example:lib", "10") },
      { scope: "private", resource: lib("lib-secret-10", "http://example.org/lib", "1.0") },

      // QuestionnaireResponse.questionnaire canonical reference fixtures (incl. #child fragments & /q/sub)
      {
        scope: "public",
        resource: {
          resourceType: "QuestionnaireResponse",
          id: "qr-unver",
          status: "completed",
          questionnaire: "http://example.org/q",
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "QuestionnaireResponse",
          id: "qr-v1",
          status: "completed",
          questionnaire: "http://example.org/q|1",
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "QuestionnaireResponse",
          id: "qr-v10",
          status: "completed",
          questionnaire: "http://example.org/q|1.0",
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "QuestionnaireResponse",
          id: "qr-v123",
          status: "completed",
          questionnaire: "http://example.org/q|1.2.3",
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "QuestionnaireResponse",
          id: "qr-v10x",
          status: "completed",
          questionnaire: "http://example.org/q|10",
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "QuestionnaireResponse",
          id: "qr-sub",
          status: "completed",
          questionnaire: "http://example.org/q/sub|1.0",
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "QuestionnaireResponse",
          id: "qr-sib",
          status: "completed",
          questionnaire: "http://example.org/q2|1.0",
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "QuestionnaireResponse",
          id: "qr-frag-unver",
          status: "completed",
          questionnaire: "http://example.org/q#child",
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "QuestionnaireResponse",
          id: "qr-frag-v10",
          status: "completed",
          questionnaire: "http://example.org/q|1.0#child",
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "QuestionnaireResponse",
          id: "qr-frag-v12",
          status: "completed",
          questionnaire: "http://example.org/q|1.2#child",
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "QuestionnaireResponse",
          id: "qr-frag-v10x",
          status: "completed",
          questionnaire: "http://example.org/q|10#child",
        },
      },

      // MeasureReport.measure canonical fixtures (incl. descendant, fragment, unversioned)
      {
        scope: "public",
        resource: {
          resourceType: "MeasureReport",
          id: "mr-unver",
          status: "complete",
          type: "individual",
          measure: "http://example.org/m",
          period: { start: "2024-01-01", end: "2024-01-31" },
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "MeasureReport",
          id: "mr-v10",
          status: "complete",
          type: "individual",
          measure: "http://example.org/m|1.0",
          period: { start: "2024-01-01", end: "2024-01-31" },
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "MeasureReport",
          id: "mr-v10x",
          status: "complete",
          type: "individual",
          measure: "http://example.org/m|10.0",
          period: { start: "2024-01-01", end: "2024-01-31" },
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "MeasureReport",
          id: "mr-sub",
          status: "complete",
          type: "individual",
          measure: "http://example.org/m/sub|1.0",
          period: { start: "2024-01-01", end: "2024-01-31" },
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "MeasureReport",
          id: "mr-frag",
          status: "complete",
          type: "individual",
          measure: "http://example.org/m|1.0#child",
          period: { start: "2024-01-01", end: "2024-01-31" },
        },
      },

      // Resource._profile canonical fixtures (incl. descendant, #child fragments, multi-valued, missing)
      {
        scope: "public",
        resource: {
          resourceType: "Task",
          id: "t-prof-10",
          meta: { profile: ["http://example.org/p|1.0"] },
          status: "requested",
          intent: "order",
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "Task",
          id: "t-prof-123",
          meta: { profile: ["http://example.org/p|1.2.3"] },
          status: "requested",
          intent: "order",
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "Task",
          id: "t-prof-10x",
          meta: { profile: ["http://example.org/p|10"] },
          status: "requested",
          intent: "order",
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "Task",
          id: "t-prof-unver",
          meta: { profile: ["http://example.org/p"] },
          status: "requested",
          intent: "order",
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "Task",
          id: "t-prof-sub",
          meta: { profile: ["http://example.org/p/sub|2.0"] },
          status: "requested",
          intent: "order",
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "Task",
          id: "t-prof-frag-unver",
          meta: { profile: ["http://example.org/p#child"] },
          status: "requested",
          intent: "order",
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "Task",
          id: "t-prof-frag-10",
          meta: { profile: ["http://example.org/p|1.0#child"] },
          status: "requested",
          intent: "order",
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "Task",
          id: "t-prof-frag-12",
          meta: { profile: ["http://example.org/p|1.2#child"] },
          status: "requested",
          intent: "order",
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "Task",
          id: "t-prof-multi",
          meta: { profile: ["http://example.org/p|1.0", "http://example.org/other|2.0"] },
          status: "requested",
          intent: "order",
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "Task",
          id: "t-prof-none",
          status: "requested",
          intent: "order",
        },
      },
    ]);

    // Update q-v10 and lib-v10 so their resource history meta.versionId becomes "2" while business version remains "1.0".
    await transaction(reader.db, writer, {
      resourceType: "Bundle",
      type: "transaction",
      entry: [
        {
          request: { method: "PUT", url: "Questionnaire/q-v10" },
          resource: {
            resourceType: "Questionnaire",
            id: "q-v10",
            status: "active",
            url: "http://example.org/q",
            version: "1.0",
            title: "Revised content, same business version 1.0",
          },
        },
        {
          request: { method: "PUT", url: "Library/lib-v10" },
          resource: {
            resourceType: "Library",
            id: "lib-v10",
            status: "active",
            type: { coding: [{ code: "logic-library" }] },
            url: "http://example.org/lib",
            version: "1.0",
            title: "Revised content, same business version 1.0",
          },
        },
      ],
    });
  });

  test("Questionnaire and Library unversioned, exact, version-prefix :below, fragments, case sensitivity, and escapes", async () => {
    // Confirm meta.versionId is "2" while business version is "1.0".
    const qRead = await reader.engine.read(publicGrant, "Questionnaire/q-v10");
    expect(qRead.meta.versionId).toBe("2");
    expect(qRead.version).toBe("1.0");
    const libRead = await reader.engine.read(publicGrant, "Library/lib-v10");
    expect(libRead.meta.versionId).toBe("2");
    expect(libRead.version).toBe("1.0");

    // Unversioned url= matches parent business versions + unversioned, excluding #child, subpath, sibling, uppercase URL, hidden.
    expect(
      await matchIds(publicGrant, "Questionnaire", "url=http://example.org/q&_sort=_id")
    ).toEqual([
      "q-case-lower",
      "q-case-upper",
      "q-unver",
      "q-v1",
      "q-v10",
      "q-v10-draft",
      "q-v100",
      "q-v101",
      "q-v10x",
      "q-v123",
      "q-v20",
    ]);
    expect(
      await matchIds(publicGrant, "Library", "url=http://example.org/lib&_sort=_id")
    ).toEqual(["lib-unver", "lib-v1", "lib-v10", "lib-v10x", "lib-v123"]);

    // Exact canonical url|version matches business version independently of meta.versionId="2".
    expect(
      await matchIds(publicGrant, "Questionnaire", "url=http://example.org/q|1.0&_sort=_id")
    ).toEqual(["q-v10"]);
    expect(
      await matchIds(publicGrant, "Questionnaire", "url=http://example.org/q|2&_sort=_id")
    ).toEqual([]);
    expect(
      await matchIds(publicGrant, "Questionnaire", "url=http://example.org/q|2.0&_sort=_id")
    ).toEqual(["q-v20"]);
    expect(
      await matchIds(publicGrant, "Library", "url=http://example.org/lib|1.0&_sort=_id")
    ).toEqual(["lib-v10"]);
    expect(
      await matchIds(publicGrant, "Library", "url=http://example.org/lib|2&_sort=_id")
    ).toEqual([]);

    // Case-sensitive canonical URL identity AND case-sensitive mixed-case business versions across ordinary & _filter.
    expect(
      await matchIds(publicGrant, "Questionnaire", "url=http://example.org/Q|1.0")
    ).toEqual(["q-url-upper"]);
    expect(
      await matchIds(publicGrant, "Questionnaire", "url=http://example.org/q|1.0-Beta")
    ).toEqual(["q-case-upper"]);
    expect(
      await matchIds(publicGrant, "Questionnaire", "url=http://example.org/q|1.0-beta")
    ).toEqual(["q-case-lower"]);
    expect(
      await matchIds(publicGrant, "Questionnaire", "version=1.0-Beta")
    ).toEqual(["q-case-upper"]);
    expect(
      await matchIds(publicGrant, "Questionnaire", "url:below=http://example.org/q|1.0-Beta")
    ).toEqual(["q-case-upper"]);
    expect(
      await matchIds(
        publicGrant,
        "Questionnaire",
        "_filter=" + encodeURIComponent('url eq "http://example.org/q|1.0-Beta"')
      )
    ).toEqual(["q-case-upper"]);
    expect(
      await matchIds(
        publicGrant,
        "Questionnaire",
        "_filter=" + encodeURIComponent('url eq "http://example.org/Q|1.0"')
      )
    ).toEqual(["q-url-upper"]);

    // Version-prefix :below (dot boundary): excludes #child fragments, 10, 2.0, unversioned, and /q/sub.
    expect(
      await matchIds(publicGrant, "Questionnaire", "url:below=http://example.org/q|1&_sort=_id")
    ).toEqual(["q-case-lower", "q-case-upper", "q-v1", "q-v10", "q-v10-draft", "q-v100", "q-v101", "q-v123"]);
    expect(
      await matchIds(publicGrant, "Questionnaire", "url:below=http://example.org/q|1.0&_sort=_id")
    ).toEqual(["q-v10", "q-v10-draft", "q-v100"]);
    expect(
      await matchIds(publicGrant, "Questionnaire", "url:below=http://example.org/q|1.&_sort=_id")
    ).toEqual(["q-case-lower", "q-case-upper", "q-v10", "q-v10-draft", "q-v100", "q-v101", "q-v123"]);
    // Version-qualified :below works on both http and urn schemes!
    expect(
      await matchIds(publicGrant, "Library", "url:below=http://example.org/lib|1&_sort=_id")
    ).toEqual(["lib-v1", "lib-v10", "lib-v123"]);
    expect(
      await matchIds(publicGrant, "Library", "url:below=urn:example:lib|1&_sort=_id")
    ).toEqual(["lib-urn-10"]);

    // #child fragment preservation & exclusion from parent matches on definitional Questionnaire.
    expect(
      await matchIds(publicGrant, "Questionnaire", "url=" + encodeURIComponent("http://example.org/q#child") + "&_sort=_id")
    ).toEqual(["q-frag-10", "q-frag-12", "q-frag-unver"]);
    expect(
      await matchIds(publicGrant, "Questionnaire", "url=" + encodeURIComponent("http://example.org/q|1.0#child"))
    ).toEqual(["q-frag-10"]);
    expect(
      await matchIds(publicGrant, "Questionnaire", "url:below=" + encodeURIComponent("http://example.org/q|1#child") + "&_sort=_id")
    ).toEqual(["q-frag-10", "q-frag-12"]);
    expect(
      await matchIds(publicGrant, "Questionnaire", "url:below=" + encodeURIComponent("http://example.org/q#child") + "&_sort=_id")
    ).toEqual(["q-frag-10", "q-frag-12", "q-frag-unver"]);

    // Hierarchical unversioned path :below on definitional url matches /q and /q/sub, EXCLUDING #child, /q2, example.org.evil.
    expect(
      await matchIds(publicGrant, "Questionnaire", "url:below=http://example.org/q&_sort=_id")
    ).toEqual([
      "q-case-lower",
      "q-case-upper",
      "q-sub",
      "q-unver",
      "q-v1",
      "q-v10",
      "q-v10-draft",
      "q-v100",
      "q-v101",
      "q-v10x",
      "q-v123",
      "q-v20",
    ]);
    expect(
      await matchIds(publicGrant, "Questionnaire", "url:below=http://example.org/&_sort=_id")
    ).not.toContain("q-evil");
    expect(
      await matchIds(publicGrant, "Questionnaire", "url:below=http://example.org/&_sort=_id")
    ).not.toContain("q-frag-10");
    expect(
      await matchIds(publicGrant, "Library", "url:below=http://example.org/lib&_sort=_id")
    ).toEqual(["lib-sub", "lib-unver", "lib-v1", "lib-v10", "lib-v10x", "lib-v123"]);

    // FHIR escape decoding in ordinary search AND _filter (escaped literal pipe in URL and in version).
    expect(
      await matchIds(publicGrant, "Questionnaire", "url=" + encodeURIComponent("http://example.org/q\\|lit|1.0"))
    ).toEqual(["q-esc-url"]);
    expect(
      await matchIds(publicGrant, "Questionnaire", "url=" + encodeURIComponent("http://example.org/q-esc|1\\|a"))
    ).toEqual(["q-esc-ver"]);
    expect(
      await matchIds(
        publicGrant,
        "Questionnaire",
        "_filter=" + encodeURIComponent('url eq "http://example.org/q\\\\|lit|1.0"')
      )
    ).toEqual(["q-esc-url"]);
    expect(
      await matchIds(
        publicGrant,
        "Questionnaire",
        "_filter=" + encodeURIComponent('url eq "http://example.org/q-esc|1\\\\|a"')
      )
    ).toEqual(["q-esc-ver"]);

    // Comma alternatives (OR), repeated parameters (AND), and :missing.
    expect(
      await matchIds(
        publicGrant,
        "Questionnaire",
        "url=http://example.org/q|1.0,http://example.org/q/sub|1.0&_sort=_id"
      )
    ).toEqual(["q-sub", "q-v10"]);
    expect(
      await matchIds(
        publicGrant,
        "Questionnaire",
        "url=http://example.org/q|1.0&url=http://example.org/q|2.0"
      )
    ).toEqual([]);
    expect(await matchIds(publicGrant, "Questionnaire", "url:missing=true")).toEqual(["q-no-url"]);

    // _filter ne vs not(eq): ne requires url to exist (excludes q-no-url), while not(eq) includes q-no-url!
    const neRes = await matchIds(
      publicGrant,
      "Questionnaire",
      "_filter=" + encodeURIComponent('url ne "http://example.org/q|1.0"') + "&_sort=_id"
    );
    expect(neRes).not.toContain("q-v10");
    expect(neRes).not.toContain("q-no-url");
    expect(neRes).toContain("q-v20");
    expect(neRes).toContain("q-unver");
    const notEqRes = await matchIds(
      publicGrant,
      "Questionnaire",
      "_filter=" + encodeURIComponent('not (url eq "http://example.org/q|1.0")') + "&_sort=_id"
    );
    expect(notEqRes).not.toContain("q-v10");
    expect(notEqRes).toContain("q-no-url");
    expect(notEqRes).toContain("q-v20");
  });

  test("canonical reference & _profile :below rejects URL descendants, preserves #child fragments, aligns :not/ne/not(), and rejects urn: path :below", async () => {
    // 1. QuestionnaireResponse.questionnaire: parent queries exclude #child and /q/sub; :below matches exact canonical identity ONLY!
    expect(
      await matchIds(publicGrant, "QuestionnaireResponse", "questionnaire=http://example.org/q&_sort=_id")
    ).toEqual(["qr-unver", "qr-v1", "qr-v10", "qr-v10x", "qr-v123"]);
    expect(
      await matchIds(publicGrant, "QuestionnaireResponse", "questionnaire=http://example.org/q|1.0")
    ).toEqual(["qr-v10"]);
    expect(
      await matchIds(publicGrant, "QuestionnaireResponse", "questionnaire:below=http://example.org/q|1&_sort=_id")
    ).toEqual(["qr-v1", "qr-v10", "qr-v123"]);
    // Exact canonical identity ONLY on :below — MUST NOT include qr-sub (/q/sub) or qr-frag-* (#child)!
    expect(
      await matchIds(publicGrant, "QuestionnaireResponse", "questionnaire:below=http://example.org/q&_sort=_id")
    ).toEqual(["qr-unver", "qr-v1", "qr-v10", "qr-v10x", "qr-v123"]);
    // Fragment #child identity preserved across unversioned, exact, and :below!
    expect(
      await matchIds(
        publicGrant,
        "QuestionnaireResponse",
        "questionnaire=" + encodeURIComponent("http://example.org/q#child") + "&_sort=_id"
      )
    ).toEqual(["qr-frag-unver", "qr-frag-v10", "qr-frag-v10x", "qr-frag-v12"]);
    expect(
      await matchIds(
        publicGrant,
        "QuestionnaireResponse",
        "questionnaire=" + encodeURIComponent("http://example.org/q|1.0#child")
      )
    ).toEqual(["qr-frag-v10"]);
    expect(
      await matchIds(
        publicGrant,
        "QuestionnaireResponse",
        "questionnaire:below=" + encodeURIComponent("http://example.org/q|1#child") + "&_sort=_id"
      )
    ).toEqual(["qr-frag-v10", "qr-frag-v12"]);
    expect(
      await matchIds(
        publicGrant,
        "QuestionnaireResponse",
        "questionnaire:below=" + encodeURIComponent("http://example.org/q#child") + "&_sort=_id"
      )
    ).toEqual(["qr-frag-unver", "qr-frag-v10", "qr-frag-v10x", "qr-frag-v12"]);

    // 2. MeasureReport.measure: :below rejects /m/sub and #child; :not excludes matching version and preserves #child & /m/sub.
    expect(
      await matchIds(publicGrant, "MeasureReport", "measure:below=http://example.org/m|1&_sort=_id")
    ).toEqual(["mr-v10"]);
    expect(
      await matchIds(publicGrant, "MeasureReport", "measure:below=http://example.org/m&_sort=_id")
    ).toEqual(["mr-unver", "mr-v10", "mr-v10x"]);
    expect(
      await matchIds(publicGrant, "MeasureReport", "measure=" + encodeURIComponent("http://example.org/m|1.0#child"))
    ).toEqual(["mr-frag"]);
    expect(
      await matchIds(publicGrant, "MeasureReport", "measure:not=http://example.org/m|1.0&_sort=_id")
    ).toEqual(["mr-frag", "mr-sub", "mr-unver", "mr-v10x"]);

    // 3. Resource._profile: exact canonical :below rejects /p/sub & #child; fragment #child isolated; _filter ne vs not(eq) on multi-valued & missing _profile!
    expect(
      await matchIds(publicGrant, "Task", "_profile=http://example.org/p&_sort=_id")
    ).toEqual(["t-prof-10", "t-prof-10x", "t-prof-123", "t-prof-multi", "t-prof-unver"]);
    expect(
      await matchIds(publicGrant, "Task", "_profile=http://example.org/p|1.0&_sort=_id")
    ).toEqual(["t-prof-10", "t-prof-multi"]);
    expect(
      await matchIds(publicGrant, "Task", "_profile:below=http://example.org/p|1&_sort=_id")
    ).toEqual(["t-prof-10", "t-prof-123", "t-prof-multi"]);
    // Exact canonical identity ONLY on _profile:below — MUST NOT include t-prof-sub (/p/sub) or t-prof-frag-*!
    expect(
      await matchIds(publicGrant, "Task", "_profile:below=http://example.org/p&_sort=_id")
    ).toEqual(["t-prof-10", "t-prof-10x", "t-prof-123", "t-prof-multi", "t-prof-unver"]);
    expect(
      await matchIds(publicGrant, "Task", "_profile=" + encodeURIComponent("http://example.org/p#child") + "&_sort=_id")
    ).toEqual(["t-prof-frag-10", "t-prof-frag-12", "t-prof-frag-unver"]);
    expect(
      await matchIds(publicGrant, "Task", "_profile=" + encodeURIComponent("http://example.org/p|1.0#child"))
    ).toEqual(["t-prof-frag-10"]);
    expect(
      await matchIds(publicGrant, "Task", "_profile:below=" + encodeURIComponent("http://example.org/p|1#child") + "&_sort=_id")
    ).toEqual(["t-prof-frag-10", "t-prof-frag-12"]);
    // _filter ne on multi-valued _profile matches t-prof-multi (has unequal 'other|2.0') and excludes t-prof-none (no _profile);
    // _filter not(eq) excludes t-prof-multi (has matching 'p|1.0') and includes t-prof-none!
    const profNe = await matchIds(
      publicGrant,
      "Task",
      "_filter=" + encodeURIComponent('_profile ne "http://example.org/p|1.0"') + "&_sort=_id"
    );
    expect(profNe).toContain("t-prof-multi");
    expect(profNe).toContain("t-prof-frag-10");
    expect(profNe).not.toContain("t-prof-10");
    expect(profNe).not.toContain("t-prof-none");
    const profNotEq = await matchIds(
      publicGrant,
      "Task",
      "_filter=" + encodeURIComponent('not (_profile eq "http://example.org/p|1.0")') + "&_sort=_id"
    );
    expect(profNotEq).not.toContain("t-prof-multi");
    expect(profNotEq).not.toContain("t-prof-10");
    expect(profNotEq).toContain("t-prof-none");
    expect(profNotEq).toContain("t-prof-frag-10");

    // 4. Invalid canonical syntax, urn: unversioned path :below, and non-definitional URIs return 400 OperationOutcome.
    for (const [type, bad] of [
      ["Questionnaire", "url=http://example.org/q|"],
      ["Questionnaire", "url=|1.0"],
      ["Questionnaire", "url=http://example.org/q|1|2"],
      ["Questionnaire", "url=" + encodeURIComponent("http://example.org/q#")],
      ["Questionnaire", "url=" + encodeURIComponent("http://example.org/q|#child")],
      ["Questionnaire", "url=" + encodeURIComponent("http://example.org/q#a|1.0")],
      ["Questionnaire", "url=" + encodeURIComponent("http://example.org/q#a#b")],
      ["Questionnaire", "url=" + encodeURIComponent("#child")],
      ["Questionnaire", "url:below=http://example.org/q|"],
      ["Questionnaire", "url:below=|1"],
      ["Questionnaire", "url:above=http://example.org/q|1.0"],
      ["Questionnaire", "url:above=urn:example:q"],
      ["Questionnaire", "url:not=http://example.org/q|1.0"],
      ["Questionnaire", "_filter=" + encodeURIComponent('url eq "http://example.org/q|"')],
      ["Questionnaire", "_filter=" + encodeURIComponent('url eq "http://example.org/q|1|2"')],
      ["Library", "url=http://example.org/lib|"],
      ["Library", "url:below=http://example.org/lib|"],
      // Unversioned urn: path :below MUST be rejected (only hierarchical URLs support path :below; versioned urn:|1 works)!
      ["Library", "url:below=urn:example:lib"],
      ["Library", "url:below=" + encodeURIComponent("urn:example:lib#child")],
      ["QuestionnaireResponse", "questionnaire:below=http://example.org/q|"],
      ["Task", "_profile:below=http://example.org/p|"],
      ["DocumentReference", "location=http://example.org/doc|1"],
      ["DocumentReference", "location:below=urn:example:doc"],
      ["DocumentReference", "location:above=urn:example:doc"],
      ["Task", "_source=urn:src|1"],
      ["Task", "_source:below=urn:src"],
      ["Task", "_source:above=urn:src"],
      ["Task", "_profile:above=http://example.org/p"],
      ["QuestionnaireResponse", "questionnaire:above=http://example.org/q"],
    ]) {
      const res = await req(publicGrant, "GET", type, bad);
      expect(res.status, `${type}?${bad}`).toBe(400);
      expect(res.body.resourceType).toBe("OperationOutcome");
    }
  });

  test("RLS isolation, counts, continuation pages, self links, and GET/POST parity", async () => {
    // Hidden versions must not leak in exact, :below, or count queries.
    expect(
      await matchIds(publicGrant, "Questionnaire", "url=http://example.org/q|1.0&_sort=_id")
    ).toEqual(["q-v10"]);
    expect(
      (await req(publicGrant, "GET", "Questionnaire", "url=http://example.org/q|1.0&_summary=count")).body.total
    ).toBe(1);
    expect(
      await matchIds(allGrant, "Questionnaire", "url=http://example.org/q|1.0&_sort=_id")
    ).toEqual(["q-secret-10", "q-v10"]);
    expect(
      await matchIds(delegatedGrant, "Questionnaire", "url:below=http://example.org/q|1&_sort=_id")
    ).toEqual([
      "q-case-lower",
      "q-case-upper",
      "q-secret-10",
      "q-v1",
      "q-v10",
      "q-v10-draft",
      "q-v100",
      "q-v101",
      "q-v123",
    ]);
    expect(
      await matchIds(delegatedGrant, "Questionnaire", "url:below=http://example.org/q|1&_sort=_id")
    ).not.toContain("q-secret-12");
    expect(
      await matchIds(publicGrant, "Library", "url=http://example.org/lib|1.0&_sort=_id")
    ).toEqual(["lib-v10"]);
    expect(
      await matchIds(allGrant, "Library", "url=http://example.org/lib|1.0&_sort=_id")
    ).toEqual(["lib-secret-10", "lib-v10"]);

    // GET vs form POST parity + self link preservation + multi-page continuation cursor.
    const query = "url:below=http://example.org/q|1&_sort=_id&_count=3";
    const getP1 = await req(publicGrant, "GET", "Questionnaire", query);
    const postP1 = await req(publicGrant, "POST", "Questionnaire", query);
    expect(getP1.status).toBe(200);
    expect(postP1.status).toBe(200);
    expect(getP1.body.total).toBe(8);
    expect(postP1.body.total).toBe(8);
    expect(postP1.body.entry.map((e: any) => e.resource.id)).toEqual(
      getP1.body.entry.map((e: any) => e.resource.id)
    );
    const selfUrl = getP1.body.link.find((l: any) => l.relation === "self")?.url;
    expect(selfUrl).toBeDefined();
    expect(new URL(selfUrl).searchParams.get("url:below")).toBe("http://example.org/q|1");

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
    expect(seen).toEqual([
      "q-case-lower",
      "q-case-upper",
      "q-v1",
      "q-v10",
      "q-v10-draft",
      "q-v100",
      "q-v101",
      "q-v123",
    ]);

    // POST _search parity on Library exact version & :below.
    expect(
      await matchIds(publicGrant, "Library", "url=http://example.org/lib|1.0&_sort=_id", "POST")
    ).toEqual(["lib-v10"]);
    expect(
      await matchIds(publicGrant, "Library", "url:below=http://example.org/lib|1&_sort=_id", "POST")
    ).toEqual(["lib-v1", "lib-v10", "lib-v123"]);
  });

  test("contained canonical references and escaped version separators", async () => {
    const type = "QuestionnaireResponse";
    const url = "http://example.org/piped";
    await seed(reader.db, [
      {
        scope: "public",
        resource: {
          resourceType: type,
          id: "qr-contained",
          status: "completed",
          contained: [{ resourceType: "Questionnaire", id: "form", status: "active" }],
          questionnaire: "#form",
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: type,
          id: "qr-pipe",
          status: "completed",
          questionnaire: url + "|a|b#child",
        },
      },
    ]);
    for (const method of ["GET", "POST"] as const) {
      const find = (query: string) => matchIds(publicGrant, type, query, method);
      expect(await find("questionnaire=%23form")).toEqual(["qr-contained"]);
      expect(await find("_id=qr-contained&questionnaire:not=%23form")).toEqual([]);
      expect(await find("questionnaire:below=" + encodeURIComponent(url + "|a\\|b#child")))
        .toEqual(["qr-pipe"]);
      expect(await find("questionnaire:below=" + encodeURIComponent(url + "|a#child"))).toEqual([]);
      for (const query of ["questionnaire=%23", "questionnaire=%23a%23b"]) {
        expect((await req(publicGrant, method, type, query)).status).toBe(400);
      }
      expect((await req(publicGrant, method, "Questionnaire", "url=%23form")).status).toBe(400);
    }
  });
});
