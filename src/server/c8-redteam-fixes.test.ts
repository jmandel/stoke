// Cycle 8 fresh red-team & remaining-items regression tests
import { describe, expect, test } from "bun:test";
import {
  applyFhirPathPatch,
  applyJsonPatch,
  applyPatch,
  fhirPathPatch,
  fpOp,
  PatchError,
  prune,
} from "../patch";
import { applyEdit, bulkPatch, changedFields, setChanges, setOps, touchOps } from "../issuePatch";
import { CS_STATE, issueToTask, joinTracker, taskToIssue, type Issue, type Tracker } from "../model";
import { CS_CHANNEL_TYPE } from "../live/topics";
import { toMeetingBasic, toVenueLocation } from "../meetings/model";
import { BASIC } from "../workflow/templates";
import { tokenState } from "../agent/model";
import { isPrivateAddress } from "../live/server/publicAddress";
import { Bus } from "../live/server/bus";
import { subscriptions } from "../live/server/subscriptions";
import { factsBuilder } from "../live/server/facts";
import { createWorkerGuard } from "../analytics/query";
import { createMeetingsIndexService } from "./meetingsIndex";
import { serveFile, type File } from "../appBundle";
import { restriction } from "../workflow/access";
import { compileMatcher } from "../calendar/filter";

describe("Cycle 8: Patch prototype-smuggling & RFC/FHIRPath correctness", () => {
  test("B-H1: rejects __proto__, constructor, and prototype keys inside JSON Patch and FHIRPath Patch values", () => {
    const base = { resourceType: "Task", id: "t1", status: "requested" };
    const smuggled = JSON.parse(
      `[{"op":"replace","path":"/businessStatus","value":{"coding":[{"__proto__":{"system":"${CS_STATE}","code":"triage"},"display":"x"},{"system":"${CS_STATE}","code":"done"}]}}]`,
    );
    expect(() => applyPatch(base, { format: "json-patch", ops: smuggled })).toThrow(PatchError);

    const polluted = JSON.parse(`{"__proto__":{"code":"triage"},"display":"x"}`);
    expect(() => prune(polluted)).toThrow(PatchError);

    const fpSmuggled = fhirPathPatch([
      fpOp("add", "Task", {
        name: "businessStatus",
        value: ["CodeableConcept", JSON.parse(`{"coding":[{"constructor":{"x":1}}]}`)],
      }),
    ]);
    expect(() => applyFhirPathPatch(base, fpSmuggled)).toThrow(PatchError);
  });

  test("Astra M4/L1/L2: JSON Patch test requires value, same-location move is no-op, malformed move throws PatchError", () => {
    expect(() => applyJsonPatch({ id: "a" }, [{ op: "test", path: "/name" }] as any)).toThrow(PatchError);
    expect(applyJsonPatch({ id: "a" }, [{ op: "move", from: "/id", path: "/id" }])).toEqual({ id: "a" });
    expect(() => applyJsonPatch({ id: "a" }, [{ op: "move", from: "/missing", path: "/missing" }])).toThrow(PatchError);
    expect(() => applyJsonPatch({ id: "a" }, [{ op: "move", from: "/id" }] as any)).toThrow(PatchError);
  });

  test("Astra M3/L3 & Opus Questionnaire.code: FHIRPath Patch resolves nested scalar Coding.code, Questionnaire.code, parts-based insert/replace, array key, and fractional indices", () => {
    const res = { resourceType: "Task", code: { coding: [{ system: "urn:x" }] }, note: [{ text: "A" }, { text: "B" }] };
    const patched = applyFhirPathPatch(
      res,
      fhirPathPatch([fpOp("add", "Task.code.coding[0]", { name: "code", value: ["Code", "review"] })]),
    );
    expect(patched.code.coding[0]).toEqual({ system: "urn:x", code: "review" });

    // Questionnaire.code is 0..* (array)
    const qAdded = applyFhirPathPatch(
      { resourceType: "Questionnaire", id: "q1" },
      fhirPathPatch([fpOp("add", "Questionnaire", { name: "code", value: ["Coding", { code: "c1" }] })]),
    );
    expect(qAdded.code).toEqual([{ code: "c1" }]);

    // Parts-based insert and replace on Questionnaire.item preserve item.code array cardinality
    const qInserted = applyFhirPathPatch(
      { resourceType: "Questionnaire", id: "q1", item: [{ linkId: "1", type: "string" }] },
      fhirPathPatch([
        fpOp("insert", "Questionnaire.item", {
          index: 0,
          parts: [{ name: "linkId", valueString: "0" }, { name: "code", valueCoding: { code: "x" } }],
        }),
      ]),
    );
    expect(qInserted.item[0].code).toEqual([{ code: "x" }]);

    const qReplaced = applyFhirPathPatch(
      { resourceType: "Questionnaire", id: "q1", item: [{ linkId: "1", type: "string" }] },
      fhirPathPatch([
        fpOp("replace", "Questionnaire.item[0]", {
          parts: [{ name: "linkId", valueString: "1" }, { name: "code", valueCoding: { code: "y" } }],
        }),
      ]),
    );
    expect(qReplaced.item[0].code).toEqual([{ code: "y" }]);

    for (const filteredPath of ["Questionnaire.item.first()", "Questionnaire.item.where(linkId = 'a')"]) {
      const qFiltered = applyFhirPathPatch(
        { resourceType: "Questionnaire", id: "q1", item: [{ linkId: "a", type: "string" }] },
        fhirPathPatch([
          fpOp("replace", filteredPath, {
            parts: [{ name: "linkId", valueString: "a" }, { name: "code", valueCoding: { code: "z" } }],
          }),
        ]),
      );
      expect(qFiltered.item[0].code).toEqual([{ code: "z" }]);
    }

    // Non-string part name like ["__proto__"] is rejected
    expect(() =>
      applyFhirPathPatch(
        res,
        fhirPathPatch([fpOp("add", "Task", { name: "note", parts: [{ name: ["__proto__"], valueString: "x" }] })]),
      ),
    ).toThrow(PatchError);

    expect(() =>
      applyFhirPathPatch(
        res,
        fhirPathPatch([fpOp("insert", "Task.note", { index: 1.5, parts: [{ name: "text", valueMarkdown: "C" }] })]),
      ),
    ).toThrow(PatchError);
  });

  test("Astra M2: issuePatch replaces and clears multi-valued custom fields cleanly, and direct setOps rejects missing removeFields", () => {
    const tr: Tracker = joinTracker(
      { id: "tr-1", key: "T", name: "T", counter: 1, workflow: BASIC.workflow.id, fieldSet: "fs" },
      BASIC.workflow,
      { id: "fs", key: "fs", name: "F", fields: [{ key: "topic", name: "Topic", type: "text", multiple: true }] },
    );
    const baseIssue: Issue = {
      id: "t1",
      key: "T-1",
      tracker: tr.id,
      space: "sp1",
      summary: "Multi",
      description: "",
      type: "task",
      status: "todo",
      done: false,
      priority: "routine",
      labels: [],
      links: [],
      fields: { topic: ["A", "B"] },
      created: "2026-01-01T00:00:00Z",
      updated: "2026-01-01T00:00:00Z",
    };
    const t0 = issueToTask(baseIssue, tr);
    const next1 = applyEdit(baseIssue, { fields: { topic: ["C"] } }, "u1", "2026-01-02T00:00:00Z", tr);
    const t1 = prune(
      applyFhirPathPatch(t0, bulkPatch(baseIssue, next1, changedFields(baseIssue, next1), "2026-01-02T00:00:00Z", tr)),
    );
    expect(taskToIssue(t1).fields.topic).toEqual(["C"]);

    const i1 = taskToIssue(t1);
    const next2 = applyEdit(i1, { fields: { topic: [] } }, "u1", "2026-01-03T00:00:00Z", tr);
    const sets = setChanges(i1, next2);
    const t2 = prune(applyFhirPathPatch(t1, fhirPathPatch([...setOps(sets, tr), ...touchOps("2026-01-03T00:00:00Z")])));
    expect(taskToIssue(t2).fields.topic).toBeUndefined();

    expect(() =>
      setOps({ addLabels: [], removeLabels: [], addLinks: [], removeLinks: [], fields: { topic: ["C"] } }, tr),
    ).toThrow(/removeFields/);
  });
});

describe("Cycle 8: Live subscriptions, Bus, SSRF, Token, Analytics & Shell hardening", () => {
  test("B-L7: Bus.since(n) returns 'gap' when Last-Event-ID is ahead of bus.latest", () => {
    const bus = new Bus();
    bus.publish({ kind: "computed", topic: "issue-activity", focus: "Task/1", attrs: {} });
    expect(bus.since(bus.latest)).toEqual([]);
    expect(bus.since(bus.latest + 1)).toBe("gap");
    expect(bus.since(999_999)).toBe("gap");
  });

  test("B-H2 & B-L6: overlapping Subscription PUTs leave zero ghosts after DELETE, and doc-update enforces mayWriteDoc", async () => {
    const bus = new Bus();
    let ver = 1;
    const store = new Map<string, any>();
    const subs = subscriptions({
      upstream: "http://unused",
      publicUrl: "https://stoke.example",
      production: true,
      pepper: "0123456789abcdef0123456789abcdef",
      facts: factsBuilder(async () => undefined),
      deny: (status, message) => Object.assign(new Error(message), { status }),
      tokenActive: async () => true,
      mayWriteDoc: async (p, doc) => (p.practitioner === "allowed" && doc === "Composition/p1-draft" ? undefined : "Not allowed to edit"),
      bus,
      fhirFetch: async (path, init) => {
        await Bun.sleep(5);
        const method = init?.method ?? "GET";
        if (method === "POST" && path === "Subscription") {
          const body = JSON.parse(String(init?.body));
          body.id = "sub-1";
          body.meta = { ...(body.meta ?? {}), versionId: String(ver++) };
          store.set(body.id, body);
          return Response.json(body, { status: 201 });
        }
        const id = path.replace(/^Subscription\//, "");
        if (method === "GET") {
          const r = store.get(id);
          return r ? Response.json(r) : Response.json({}, { status: 404 });
        }
        if (method === "PUT") {
          const body = JSON.parse(String(init?.body));
          body.meta = { ...(body.meta ?? {}), versionId: String(ver++) };
          store.set(id, body);
          return Response.json(body);
        }
        if (method === "DELETE") {
          store.delete(id);
          return Response.json({});
        }
        return Response.json({}, { status: 404 });
      },
    });

    // B-L6: doc-update refuses authenticated user who cannot write the doc
    await expect(
      subs.write(
        "POST",
        undefined,
        {
          resourceType: "Subscription",
          status: "active",
          criteria: "https://stoke.exe.xyz/fhir/SubscriptionTopic/doc-update",
          _criteria: { extension: [{ url: "http://hl7.org/fhir/uv/subscriptions-backport/StructureDefinition/backport-filter-criteria", valueString: "Composition?doc=Composition/p1-draft" }] },
          channel: { type: "rest-hook", _type: { extension: [{ url: "http://hl7.org/fhir/uv/subscriptions-backport/StructureDefinition/backport-channel-type", valueCoding: { system: CS_CHANNEL_TYPE, code: "sse" } }] }, payload: "application/fhir+json" },
        },
        { practitioner: "denied-user", method: "github" },
      ),
    ).rejects.toThrow(/Not allowed to edit/);

    // B-H2: overlapping PUTs on an SSE Subscription leave zero ghosts after DELETE
    const principal = { practitioner: "allowed", method: "token", tokenId: "tok1", scope: "account" };
    const body = {
      resourceType: "Subscription",
      status: "active",
      criteria: "https://stoke.exe.xyz/fhir/SubscriptionTopic/site-activity",
      channel: { type: "rest-hook", _type: { extension: [{ url: "http://hl7.org/fhir/uv/subscriptions-backport/StructureDefinition/backport-channel-type", valueCoding: { system: CS_CHANNEL_TYPE, code: "sse" } }] }, payload: "application/fhir+json" },
    };
    const created = await subs.write("POST", undefined, body, principal);
    const id = created.body.id;
    await Promise.all([
      subs.write("PUT", id, { ...created.body, reason: "r1" }, principal),
      subs.write("PUT", id, { ...created.body, reason: "r2" }, principal),
      subs.write("PUT", id, { ...created.body, reason: "r3" }, principal),
    ]);
    await subs.write("DELETE", id, undefined, principal);
    expect(subs.all()).toHaveLength(0);
    const matched = subs.matching({
      kind: "change",
      seq: 1,
      at: new Date().toISOString(),
      source: "proxy",
      actor: { method: "github", practitioner: "allowed" },
      facts: { type: "Task", id: "x", version: "1", action: "create", kind: "issue", about: [] },
    });
    expect(matched).toHaveLength(0);
  });

  test("A-L4 & A-L6: SSRF blocks SIIT/6to4 relay and unparsable token expiry fails closed", () => {
    expect(isPrivateAddress("::ffff:0:a9fe:a9fe")).toBe(true);
    expect(isPrivateAddress("192.88.99.1")).toBe(true);
    expect(tokenState({ expires: "not-a-date" })).toBe("expired");
  });

  test("A-M2/M3: analytics worker guard enforces per-principal concurrency cap for signed-in users too", () => {
    const guard = createWorkerGuard({ maxTotal: 3, maxAnon: 1, maxPerPrincipal: 1, ratePerSec: 10, burst: 10 });
    const rel1 = guard.acquire({ authenticated: true, principal: "alice" });
    expect(() => guard.acquire({ authenticated: true, principal: "alice" })).toThrow(/already running/);
    const rel2 = guard.acquire({ authenticated: true, principal: "bob" });
    rel1();
    rel2();
  });

  test("Astra M1: meetingsIndex follows pagination links and aggregates venues across pages", async () => {
    const mkMeeting = (n: number) =>
      toMeetingBasic({
        id: `whova-ev-m${n}`,
        eventId: `m${n}`,
        title: `Meeting ${n}`,
        kind: "wgm",
        mode: "hybrid",
        startDate: "2026-09-14",
        endDate: "2026-09-18",
        timezone: "America/New_York",
        venueLocationId: `v${n}`,
        tracks: [],
        sessionCount: 1,
        slideCount: 0,
        videoCount: 0,
      });
    const mkVenue = (n: number) => toVenueLocation({ id: `v${n}`, eventId: `m${n}`, name: `Venue ${n}`, mode: "hybrid" });
    let pageCalls = 0;
    const svc = createMeetingsIndexService({
      publicOrigin: "https://stoke.example",
      fhirProxy: async (req) => {
        const u = new URL(req.url);
        if (u.pathname.endsWith("$meeting-counts")) return Response.json({ counts: {} });
        pageCalls++;
        if (!u.searchParams.has("page")) {
          return Response.json({
            resourceType: "Bundle",
            entry: [{ resource: mkMeeting(1) }, { resource: mkVenue(1) }],
            link: [{ relation: "next", url: "https://stoke.example/fhir/Basic?page=2" }],
          });
        }
        return Response.json({
          resourceType: "Bundle",
          entry: [{ resource: mkMeeting(2) }, { resource: mkVenue(2) }],
        });
      },
    });
    const res = await svc.handle(new Request("https://stoke.example/api/meetings"));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(pageCalls).toBe(2);
    expect(body.entries).toHaveLength(2);
    expect(body.entries[1].venue?.name).toBe("Venue 2");
  });

  test("C2-M1, C5-P2-2, Astra L4, UX N4: HTML security headers, verifiedDecision authority, calendar matcher, quoted initials", () => {
    const raw = new TextEncoder().encode("<html></html>") as Uint8Array<ArrayBuffer>;
    const file: File = { type: "text/html; charset=utf-8", raw, gz: Bun.gzipSync(raw), etag: '"1"', immutable: false };
    const resp = serveFile(new Request("https://stoke.example/"), file);
    expect(resp.headers.get("x-frame-options")).toBe("DENY");
    expect(resp.headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
    expect(resp.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");

    const move = { code: "resolve-change", name: "Resolve: change required", from: ["triaged"], to: "resolved-change-required", who: "members" as const, form: "" };
    const inputMove = { code: "provide-input", name: "Provide input", from: ["waiting-for-input"], to: "triaged", who: "members" as const, form: "" };
    const spaceWithVerified: any = {
      id: "cf-fm",
      key: "FM",
      name: "Financial Management",
      authority: {
        terms: [],
        administrators: [],
        verifiedByTracker: { FHIR: { actions: ["resolve-change"], assigneeInput: true } },
      },
    };
    const spaceDenied: any = {
      id: "cf-fm",
      key: "FM",
      name: "Financial Management",
      authority: { terms: [{ person: "u1", role: "cochair", start: "2020-01-01" }], administrators: [], verifiedByTracker: {} },
    };
    const issue: any = { status: "triaged", assignee: "u2", placement: { responsibleUnit: "hl7-fm" } };
    expect(restriction(move, spaceWithVerified, "u1", "FHIR", issue)).toBe("");
    expect(restriction(move, spaceWithVerified, "u1", "CDA", issue)).toContain("“Resolve: change required” requires");
    expect(restriction(inputMove, spaceWithVerified, "u1", "FHIR", issue)).toContain("“Provide input” requires");
    expect(restriction(inputMove, spaceWithVerified, "u2", "FHIR", issue)).toBe("");
    expect(restriction(inputMove, spaceWithVerified, "u2", "CDA", issue)).toContain("“Provide input” requires");
    expect(restriction(move, spaceDenied, "u1", "FHIR", issue)).toContain("“Resolve: change required” requires");

    const match = compileMatcher({ owners: ["o1", "o2"], q: "fhir wg" }, { version: "1", owners: [], series: [], dates: [], views: [] });
    expect(match({ id: "c1", owner: "o2", title: "FHIR WG Call", ownerName: "FM", list: "", space: "FM", notes: "", start: "", minutes: 60, audience: "public" } as any)).toBe(true);
  });
});
