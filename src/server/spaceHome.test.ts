import { describe, expect, test } from "bun:test";
import { createSpaceHomeService } from "./spaceHome";
import { SYS_SPACE_KEY } from "../model";

describe("createSpaceHomeService", () => {
  test("batches space home resources with public caching for anonymous and strict private bypass for authenticated callers", async () => {
    let proxyCalls = 0;
    const seenHeaders: Array<{ path: string; actingAs: string | null; cookie: string | null }> = [];

    const service = createSpaceHomeService({
      publicOrigin: "https://stoke.example",
      fhirProxy: async (req) => {
        proxyCalls++;
        const url = new URL(req.url);
        const path = url.pathname.replace(/^\/fhir\//, "") + url.search;
        const actingAs = req.headers.get("x-stoke-acting-as");
        const cookie = req.headers.get("cookie");
        seenHeaders.push({ path, actingAs, cookie });

        if (path.startsWith("Group?identifier=")) {
          if (path.includes("SECRET")) {
            if (!actingAs && !cookie) {
              return Response.json({ resourceType: "Bundle", type: "searchset", entry: [] });
            }
            return Response.json({
              resourceType: "Bundle",
              type: "searchset",
              entry: [
                {
                  resource: {
                    resourceType: "Group",
                    id: "space-secret",
                    name: "Secret WG",
                    identifier: [{ system: SYS_SPACE_KEY, value: "SECRET" }],
                    meta: { security: [{ code: "R" }] },
                  },
                },
              ],
            });
          }
          return Response.json({
            resourceType: "Bundle",
            type: "searchset",
            entry: [
              {
                resource: {
                  resourceType: "Group",
                  id: "space-fhiri",
                  name: "FHIR Infrastructure",
                  identifier: [{ system: SYS_SPACE_KEY, value: "FHIRI" }],
                  extension: [
                    {
                      url: "https://stoke.hl7.org/fhir/StructureDefinition/home-unit",
                      valueReference: { reference: "Organization/fhiri-org" },
                    },
                  ],
                },
              },
            ],
          });
        }
        if (path === "Group/space-fhiri/$outline") {
          return Response.json([{ id: "home-1", title: "FHIRI Home", home: true }]);
        }
        if (path === "Group/space-secret/$outline") {
          return Response.json([{ id: "secret-home", title: "Secret Home", home: true }]);
        }
        if (path === "Composition/home-1") {
          return Response.json({ resourceType: "Composition", id: "home-1", title: "FHIRI Home", status: "final" });
        }
        if (path === "Composition/secret-home") {
          return Response.json({ resourceType: "Composition", id: "secret-home", title: "Secret Home", status: "final" });
        }
        if (path.startsWith("Communication?")) {
          return Response.json({
            resourceType: "Bundle",
            type: "searchset",
            entry: [{ resource: { resourceType: "Communication", id: "c1" } }],
          });
        }
        if (path.startsWith("Basic?code=form-collection")) {
          return Response.json({
            resourceType: "Bundle",
            type: "searchset",
            entry: actingAs ? [{ resource: { resourceType: "Basic", id: "coll-priv" } }] : [],
          });
        }
        if (path.startsWith("DocumentReference?")) {
          return Response.json({ resourceType: "Bundle", type: "searchset", entry: [] });
        }
        if (path.startsWith("Task?responsible-unit=")) {
          return Response.json({ resourceType: "Bundle", type: "searchset", entry: [] });
        }
        if (path.startsWith("Composition?_id=")) {
          return Response.json({
            resourceType: "Bundle",
            type: "searchset",
            entry: [{ resource: { resourceType: "Composition", id: "home-1-draft", status: "preliminary" } }],
          });
        }
        return new Response("Not Found", { status: 404 });
      },
    });

    // 1. Anonymous request populates public cache with ETag & Vary headers.
    const r1 = await service.handle(new Request("https://stoke.example/api/space/FHIRI/home"));
    expect(r1.status).toBe(200);
    expect(r1.headers.get("cache-control")).toBe("public, max-age=30, stale-while-revalidate=120");
    expect(r1.headers.get("vary")).toContain("Cookie");
    expect(r1.headers.get("vary")).toContain("Authorization");
    expect(r1.headers.get("vary")).toContain("X-Stoke-Acting-As");
    const etag = r1.headers.get("etag");
    expect(etag).toBeTruthy();
    const body1 = await r1.json();
    expect(body1.homeId).toBe("home-1");
    expect(body1.composition.id).toBe("home-1");
    expect(body1.comments).toHaveLength(1);
    expect(body1.collections).toHaveLength(0);
    expect(body1.draft).toBeUndefined();
    const callsAfterFirst = proxyCalls;

    // 2. Second anonymous request hits cache (0 proxy calls) and supports 304 Not Modified.
    const r2 = await service.handle(
      new Request("https://stoke.example/api/space/FHIRI/home", {
        headers: { "if-none-match": etag! },
      }),
    );
    expect(r2.status).toBe(304);
    expect(proxyCalls).toBe(callsAfterFirst);

    // 3. Authenticated / acting-as request ALWAYS bypasses anonymous cache and returns private, no-store.
    const rAuth = await service.handle(
      new Request("https://stoke.example/api/space/FHIRI/home", {
        headers: { "x-stoke-acting-as": "alice" },
      }),
    );
    expect(rAuth.status).toBe(200);
    expect(rAuth.headers.get("cache-control")).toBe("private, no-store");
    expect(proxyCalls).toBeGreaterThan(callsAfterFirst);
    const bodyAuth = await rAuth.json();
    expect(bodyAuth.collections).toHaveLength(1);
    expect(bodyAuth.draft?.id).toBe("home-1-draft");
    expect(seenHeaders.some((h) => h.actingAs === "alice" && h.path.startsWith("Basic?code=form-collection"))).toBe(true);

    // 4. Restricted space invisible to anonymous -> 404 private, no-store; visible to authorized caller -> 200 private, no-store.
    const rSecretAnon = await service.handle(new Request("https://stoke.example/api/space/SECRET/home"));
    expect(rSecretAnon.status).toBe(404);
    expect(rSecretAnon.headers.get("cache-control")).toBe("private, no-store");

    const rSecretAuth = await service.handle(
      new Request("https://stoke.example/api/space/SECRET/home", {
        headers: { "x-stoke-acting-as": "alice" },
      }),
    );
    expect(rSecretAuth.status).toBe(200);
    expect(rSecretAuth.headers.get("cache-control")).toBe("private, no-store");
    expect((await rSecretAuth.json()).homeId).toBe("secret-home");

    // 5. Invalidation clears the anonymous cache.
    const callsBeforeInv = proxyCalls;
    service.invalidate();
    const r3 = await service.handle(new Request("https://stoke.example/api/space/FHIRI/home"));
    expect(r3.status).toBe(200);
    expect(proxyCalls).toBeGreaterThan(callsBeforeInv);
  });
});
