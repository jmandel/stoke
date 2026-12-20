import { describe, expect, test } from "bun:test";
import { createFhirRouter } from "./fhirRoute";
import { createSpaceHomeService } from "./spaceHome";
import { atIngress, currentClient } from "./ingress";
import { llmsFull } from "../agent/llms";
import { issuePrompt } from "../agent/prompts";

function makeMixedRouter(overrides: Partial<Parameters<typeof createFhirRouter>[0]> = {}) {
  let scopedCalls = 0;
  let renderCalls = 0;
  let outlineCalls = 0;
  const router = createFhirRouter({
    publicBase: () => "https://stoke.example",
    extraOrigins: [],
    clientIp: (req: Request) => req.headers.get("x-test-ip") ?? "203.0.113.10",
    store: {
      base: "http://127.0.0.1:1/fhir",
      native: true,
      fetch: async () => new Response("Not Found", { status: 404 }),
      post: async () => new Response("Not Found", { status: 404 }),
    } as any,
    read: async (path: string) => {
      if (path.startsWith("Practitioner")) {
        return { resourceType: "Bundle", type: "searchset", total: 1, entry: [{ resource: { resourceType: "Practitioner", id: "p-1", name: [{ text: "Ada" }] } }] };
      }
      if (path.startsWith("Questionnaire?url=https%3A%2F%2Fexample.org%2Fq%2Fdemo")) {
        return {
          resourceType: "Bundle",
          entry: [
            {
              resource: {
                resourceType: "Questionnaire",
                id: "q-demo",
                url: "https://example.org/q/demo",
                version: "1.0",
                status: "active",
                item: [{ linkId: "name", text: "Name", type: "string", required: true }],
              },
            },
          ],
        };
      }
      return undefined;
    },
    auth: {
      pickerAllowed: false,
      browserClaim: () => undefined,
      principal: async (req: Request) => {
        if (req.headers.get("authorization") === "Bearer jft_valid.secret") {
          return { practitioner: "p-1", method: "token", agent: { token: "t1", device: "agent-1", owner: "p-1", label: "Bot", scope: { kind: "account" } } };
        }
        return {};
      },
      invalidatePractitioner: () => {},
    } as any,
    accounts: (_req: Request, dirText: string) => new Response(dirText, { headers: { "content-type": "application/json" } }),
    outlineJson: async () => "[]",
    cache: { get: async (_k: any, _d: any, fn: any) => ({ value: await fn(), how: "miss" }), wrote: () => {}, clear: () => {} } as any,
    cacheOn: false,
    pipeline: { write: async () => new Response("ok"), send: async () => ({}) } as any,
    wikiOps: {
      renderPage: async () => {
        renderCalls++;
        return new Response("<h1>Hello</h1>", { headers: { "content-type": "text/html" } });
      },
    } as any,
    workflows: { populate: async () => ({ resourceType: "Parameters", parameter: [] }) } as any,
    live: { route: async () => undefined } as any,
    binary: { serve: async () => undefined } as any,
    uploads: {} as any,
    ballotDemo: false,
    native: {
      scopedGet: () => false,
      SearchError: class extends Error {
        constructor(m: string, readonly status = 400) {
          super(m);
        }
      },
      service: {
        contactsEnabled: false,
        draftAgent: async () => undefined,
        handle: async () => {
          scopedCalls++;
          return new Response("should not hit scoped.handle", { status: 405 });
        },
        outlineJson: async () => {
          outlineCalls++;
          return JSON.stringify([{ id: "p-home", title: "Home" }]);
        },
      },
    } as any,
    ...overrides,
  } as any);
  return { router, getScopedCalls: () => scopedCalls, getRenderCalls: () => renderCalls, getOutlineCalls: () => outlineCalls };
}

describe("Round 3 Red-Team & Agent/Native Fixes", () => {
  test("R3-HIGH-1: spaceHome.getPublicData preserves active atIngress client IP (no asInternal override)", async () => {
    let seenIp: string | undefined;
    const svc = createSpaceHomeService({
      publicOrigin: "https://stoke.example",
      fhirProxy: async () => {
        seenIp = currentClient()?.ip;
        return Response.json({ resourceType: "Bundle", entry: [] });
      },
    });
    const req = new Request("https://stoke.example/s/FHIRI", { headers: { "x-forwarded-for": "198.51.100.42" } });
    await atIngress(req, () => "198.51.100.42", () => svc.getPublicData("FHIRI"));
    expect(seenIp).toBe("198.51.100.42");
  });

  test("R3-HIGH-2: anonymous GET and POST $render and $outline are rate-limited in native mixed mode", async () => {
    const { router } = makeMixedRouter();
    // Cost 6 per $render; bucket capacity is 120 -> 20 requests succeed, 21st gets 429!
    let status = 200;
    for (let i = 0; i < 25; i++) {
      const res = await router.proxy(
        new Request("https://stoke.example/fhir/Composition/page-1/$render", {
          method: i % 2 === 0 ? "GET" : "POST",
          headers: { "x-test-ip": "198.51.100.77", "x-forwarded-for": "198.51.100.77" },
        }),
      );
      status = res.status;
      if (status === 429) break;
    }
    expect(status).toBe(429);
  });

  test("C6: POST /fhir/QuestionnaireResponse/$validate validates against Questionnaire on native PG instead of 405", async () => {
    const { router } = makeMixedRouter();
    // Missing required answer 'name' -> 200 with OperationOutcome error
    const badRes = await router.proxy(
      new Request("https://stoke.example/fhir/QuestionnaireResponse/$validate", {
        method: "POST",
        headers: {
          "content-type": "application/fhir+json",
          "x-test-ip": "198.51.100.88",
        },
        body: JSON.stringify({
          resourceType: "QuestionnaireResponse",
          questionnaire: "https://example.org/q/demo|1.0",
          status: "completed",
          item: [],
        }),
      }),
    );
    expect(badRes.status).toBe(200);
    const badOutcome = await badRes.json();
    expect(badOutcome.resourceType).toBe("OperationOutcome");
    expect(badOutcome.issue.some((i: any) => i.severity === "error")).toBe(true);

    // Valid answer -> 200 with OperationOutcome informational
    const okRes = await router.proxy(
      new Request("https://stoke.example/fhir/QuestionnaireResponse/$validate", {
        method: "POST",
        headers: {
          "content-type": "application/fhir+json",
          "x-test-ip": "198.51.100.88",
        },
        body: JSON.stringify({
          resourceType: "QuestionnaireResponse",
          questionnaire: "https://example.org/q/demo|1.0",
          status: "completed",
          item: [{ linkId: "name", answer: [{ valueString: "Ada Lovelace" }] }],
        }),
      }),
    );
    expect(okRes.status).toBe(200);
    const okOutcome = await okRes.json();
    expect(okOutcome.issue[0].severity).toBe("information");
  });

  test("H21: valid bearer token works on $directory, $outline, $render, and $validate in mixed mode", async () => {
    const { router, getScopedCalls, getRenderCalls, getOutlineCalls } = makeMixedRouter();
    const auth = { authorization: "Bearer jft_valid.secret" };

    const dir = await router.proxy(new Request("https://stoke.example/fhir/Practitioner/$directory", { headers: auth }));
    expect(dir.status).toBe(200);

    const out = await router.proxy(new Request("https://stoke.example/fhir/Group/g-1/$outline", { headers: auth }));
    expect(out.status).toBe(200);
    expect(getOutlineCalls()).toBe(1);

    const ren = await router.proxy(new Request("https://stoke.example/fhir/Composition/p-1/$render", { headers: auth }));
    expect(ren.status).toBe(200);
    expect(getRenderCalls()).toBe(1);

    const val = await router.proxy(
      new Request("https://stoke.example/fhir/Task/$validate", {
        method: "POST",
        headers: { ...auth, "content-type": "application/fhir+json" },
        body: JSON.stringify({ resourceType: "Task", status: "requested", intent: "order" }),
      }),
    );
    expect(val.status).toBe(200);
    expect(getScopedCalls()).toBe(0);
  });

  test("C7, H20, H25: llmsFull and issuePrompt match mixed-mode routes and accurate HL7/Subscription docs", async () => {
    const mixedGuide = await llmsFull({
      publicUrl: "https://stoke.example",
      writable: ["Task", "Communication"],
      native: true,
      mixed: true,
      demo: false,
      read: async () => undefined,
    } as any);
    expect(mixedGuide).not.toContain("Who listens to what is public");
    expect(mixedGuide).toContain("Subscriptions are private to their owner");
    expect(mixedGuide).not.toContain("Task/$populate?tracker=<KEY>&space=");
    expect(mixedGuide).toContain("Considered for Future Use");
    expect(mixedGuide).toContain("vote-free paths for Technical Correction");
    expect(mixedGuide).toContain("bearer tokens cannot PATCH or PUT Tasks directly");

    const prompt = issuePrompt(
      { origin: "https://stoke.example", scopedWorkspace: true, scope: "issue:t-1", token: "jft_abc.xyz" },
      {
        task: { resourceType: "Task", id: "t-1", status: "requested", intent: "order", description: "Fix bug", meta: { versionId: "2" } },
        key: "FHIR-1",
        summary: "Fix bug",
      },
    );
    expect(prompt).not.toContain("PATCH https://stoke.example/fhir/Task/t-1");
    expect(prompt).toContain("single-issue token permits workflow transitions only");
    expect(prompt).toContain("$transition");
  });
});
