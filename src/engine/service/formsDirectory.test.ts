import { describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { initialize, seed } from "../store";
import { ScopedService } from "./index";
import { answerScope } from "../access/collections";
import { authorityScope, policyResource } from "../access";
import { collectionExtension, collectionResource, documentCollectionSystem } from "../../forms/collection";
import { CS_MEETING_MATERIAL, toMaterialDocumentReference, toMeetingBasic, toSessionAppointment } from "../../meetings/model";
import { EXT_PAGE, markdownToSections, pageComposition } from "../../wiki/model";
import { NS } from "../../model";

const url = process.env.ENGINE_TEST_DB;
const BASE = "https://stoke.example/fhir";

async function freshDb(dsn: string) {
  const db = new SQL(dsn);
  await db.unsafe("drop schema public cascade; create schema public; grant usage on schema public to public").simple();
  await initialize(db);
  return db;
}

describe("formsDirectory operations ($structured-pages, $form-collections, $meeting-counts)", () => {
  test.skipIf(!url)("enforces RLS across private answer-* scopes, whova-private forms, structured pages, and meeting counts", async () => {
    const db = await freshDb(url!);
    try {
      const alice = "Practitioner/alice";
      const bob = "Practitioner/bob";
      const manager = "Practitioner/carol";

      const publicPage = pageComposition({
        id: "page-pub",
        title: "Public Spec Proposal",
        space: "sp-pub",
        sections: markdownToSections("Hello"),
        author: "alice",
        date: "2026-04-10T12:00:00Z",
      });
      publicPage.extension = [
        ...(publicPage.extension || []),
        { url: `${NS}/StructureDefinition/structured-questionnaire`, valueReference: { reference: "Questionnaire/q-pub" } },
        { url: `${NS}/StructureDefinition/structured-response`, valueReference: { reference: "#page-answers" } },
      ];
      publicPage.contained = [
        {
          resourceType: "QuestionnaireResponse",
          id: "page-answers",
          status: "completed",
          item: [{ linkId: "big", text: "Giant payload", answer: [{ valueString: "x".repeat(4000) }] }],
        },
      ];

      const containedSchemaPage = pageComposition({
        id: "page-wiki-tmpl",
        title: "Contained Schema Page",
        space: "sp-pub",
        sections: markdownToSections("Body"),
        author: "alice",
        date: "2026-04-12T12:00:00Z",
        fromTemplate: "Composition/tmpl-wiki/_history/1",
      });
      containedSchemaPage.extension = [
        ...(containedSchemaPage.extension || []),
        { url: `${NS}/StructureDefinition/structured-questionnaire`, valueReference: { reference: "#page-schema" } },
      ];
      containedSchemaPage.contained = [
        { resourceType: "Questionnaire", id: "page-schema", status: "active" },
      ];

      const wikiTemplate = pageComposition({
        id: "tmpl-wiki",
        title: "Track Kickoff Template",
        space: "sp-pub",
        type: "wiki-template",
        sections: markdownToSections("Template"),
      });

      const archivedPage = pageComposition({
        id: "page-archived",
        title: "Archived Structured Page",
        space: "sp-pub",
        sections: markdownToSections("Old"),
      });
      archivedPage.category = [{ coding: [{ system: `${NS}/CodeSystem/wiki`, code: "archived" }] }];
      archivedPage.extension = [
        { url: `${NS}/StructureDefinition/structured-questionnaire`, valueReference: { reference: "Questionnaire/q-pub" } },
      ];

      const secretPage = pageComposition({
        id: "page-secret",
        title: "Secret Structured Page",
        space: "sp-priv",
        sections: markdownToSections("Classified"),
      });
      secretPage.extension = [
        { url: `${NS}/StructureDefinition/structured-questionnaire`, valueReference: { reference: "Questionnaire/q-pub" } },
      ];

      const pubCollection = collectionResource({
        id: "fc-pub",
        title: "Public Survey",
        home: "page-pub",
        questionnaire: "https://stoke.example/q/survey|1",
        status: "open",
        submit: "signed-in-readers",
        amend: "author",
        visibility: "readers",
      });

      const privCollection = {
        ...collectionResource({
          id: "fc-priv",
          title: "Private Reports",
          home: "page-pub",
          questionnaire: "https://stoke.example/q/survey|1",
          status: "open",
          submit: "signed-in-readers",
          amend: "author",
          visibility: "private",
        }),
        author: { reference: manager },
      };

      const sharedDocCollection = collectionResource({
        id: "fc-shared",
        title: "Shared Charter",
        home: "page-pub",
        questionnaire: "https://stoke.example/q/survey|1",
        status: "open",
        submit: "disabled",
        amend: "editors",
        visibility: "readers",
      });

      const meeting = toMeetingBasic({
        id: "whova-ev-septw-202609",
        eventId: "septw_202609",
        title: "2026-09 WGM",
        kind: "wgm",
        mode: "hybrid",
        startDate: "2026-09-14",
        endDate: "2026-09-18",
        timezone: "America/New_York",
        tracks: [],
      });
      const session1 = toSessionAppointment({
        id: "whova-s-septw-1",
        eventId: "septw_202609",
        meetingId: "whova-ev-septw-202609",
        sessionId: "1",
        title: "Opening Plenary",
        status: "booked",
        kind: "wgm",
        tracks: [],
        speakers: [],
        start: "2026-09-14T13:00:00Z",
        end: "2026-09-14T14:00:00Z",
      });
      const slide1 = toMaterialDocumentReference({
        id: "whova-doc-slide-1",
        eventId: "septw_202609",
        sourceKey: "slide-1",
        meetingId: "whova-ev-septw-202609",
        sessionId: "whova-s-septw-1",
        kind: "slide-deck",
        title: "Deck 1",
        contentType: "application/pdf",
        url: "https://slides.example/1.pdf",
      });
      const video1 = toMaterialDocumentReference({
        id: "whova-doc-video-1",
        eventId: "septw_202609",
        sourceKey: "video-1",
        meetingId: "whova-ev-septw-202609",
        sessionId: "whova-s-septw-1",
        kind: "video-recording",
        title: "Recording 1",
        url: "https://video.example/1",
      });
      const privateSession = toSessionAppointment({
        id: "whova-s-priv-1",
        eventId: "septw_202609",
        meetingId: "whova-ev-septw-202609",
        sessionId: "priv",
        title: "Private Session",
        status: "booked",
        kind: "wgm",
        tracks: [],
        speakers: [],
        start: "2026-09-14T15:00:00Z",
        end: "2026-09-14T16:00:00Z",
      });

      await seed(db, [
        { scope: "public", resource: { resourceType: "Practitioner", id: "alice", active: true, name: [{ text: "Alice" }] } },
        { scope: "public", resource: { resourceType: "Practitioner", id: "bob", active: true, name: [{ text: "Bob" }] } },
        { scope: "public", resource: { resourceType: "Practitioner", id: "carol", active: true, name: [{ text: "Carol" }] } },
        { scope: "public", resource: { resourceType: "Group", id: "sp-pub", type: "practitioner", actual: true, name: "Public Space" } },
        { scope: "space-priv", resource: { resourceType: "Group", id: "sp-priv", type: "practitioner", actual: true, name: "Secret Space" } },
        {
          scope: authorityScope,
          resource: policyResource({
            id: "pol-priv",
            scope: "space-priv",
            root: "Group/sp-priv",
            readers: [{ kind: "person", reference: alice }],
            managers: [manager],
          }),
        },
        {
          scope: "public",
          resource: {
            resourceType: "Questionnaire",
            id: "q-pub",
            url: "https://stoke.example/q/survey",
            version: "1",
            status: "active",
            title: "Survey Form",
            item: [{ linkId: "q1", text: "Huge question list", type: "string" }],
          },
        },
        {
          scope: "whova-private",
          resource: {
            resourceType: "Questionnaire",
            id: "q-whova-secret",
            url: "https://stoke.example/q/whova-poll",
            version: "1",
            status: "active",
            title: "Whova Private Poll",
          },
        },
        { scope: "public", resource: publicPage },
        { scope: "public", resource: containedSchemaPage },
        { scope: "public", resource: wikiTemplate },
        { scope: "public", resource: archivedPage },
        { scope: "space-priv", resource: secretPage },
        { scope: "public", resource: pubCollection },
        { scope: "public", resource: privCollection },
        { scope: "public", resource: sharedDocCollection },
        // Public collection responses
        {
          scope: "public",
          resource: {
            resourceType: "QuestionnaireResponse",
            id: "qr-pub-1",
            status: "completed",
            extension: [collectionExtension("fc-pub")],
          },
        },
        {
          scope: "public",
          resource: {
            resourceType: "QuestionnaireResponse",
            id: "qr-pub-2",
            status: "amended",
            extension: [collectionExtension("fc-pub")],
          },
        },
        // Shared document single in-progress response
        {
          scope: "public",
          resource: {
            resourceType: "QuestionnaireResponse",
            id: "qr-shared-1",
            status: "in-progress",
            extension: [collectionExtension("fc-shared")],
          },
        },
        // Private collection responses in separate answer-* scopes!
        {
          scope: answerScope("fc-priv", alice),
          resource: {
            resourceType: "QuestionnaireResponse",
            id: "qr-priv-alice",
            status: "completed",
            author: { reference: alice },
            extension: [collectionExtension("fc-priv")],
          },
        },
        {
          scope: answerScope("fc-priv", bob),
          resource: {
            resourceType: "QuestionnaireResponse",
            id: "qr-priv-bob",
            status: "completed",
            author: { reference: bob },
            extension: [collectionExtension("fc-priv")],
          },
        },
        // Meeting + session + materials
        { scope: "public", resource: meeting },
        { scope: "public", resource: session1 },
        { scope: "public", resource: slide1 },
        { scope: "public", resource: video1 },
        { scope: "space-priv", resource: privateSession },
      ]);

      const service = new ScopedService(db, BASE, "test-pepper-forms-dir");
      const call = async (path: string, actor?: string) => {
        const res = await service.handle(new Request(`${BASE}/${path}`), actor);
        return { status: res.status, json: await res.json() };
      };

      // 1. $structured-pages: anon sees public + #page-schema wiki template title, NOT archived, NOT secret space, NO contained payload
      const spAnon = await call("Composition/$structured-pages");
      expect(spAnon.status).toBe(200);
      expect(spAnon.json.pages.map((p: any) => p.id)).toEqual(["page-pub", "page-wiki-tmpl"]);
      expect(spAnon.json.pages.find((p: any) => p.id === "page-wiki-tmpl").template).toBe("wiki:tmpl-wiki");
      expect(spAnon.json.wikiTemplates["tmpl-wiki"]).toBe("Track Kickoff Template");
      expect(spAnon.json.forms.map((f: any) => f.id)).toEqual(["q-pub"]);
      expect(JSON.stringify(spAnon.json)).not.toContain("Giant payload");
      expect(JSON.stringify(spAnon.json)).not.toContain("Secret Structured Page");

      // Alice (member of space-priv) sees secretPage too
      const spAlice = await call("Composition/$structured-pages", alice);
      expect(spAlice.status).toBe(200);
      expect(spAlice.json.pages.map((p: any) => p.id)).toEqual(["page-pub", "page-secret", "page-wiki-tmpl"]);

      // 2. $form-collections: private answer-* counts MUST strictly follow RLS!
      const fcAnon = await call("Basic/$form-collections?templates=all");
      expect(fcAnon.status).toBe(200);
      const byIdAnon = new Map<string, any>(fcAnon.json.collections.map((c: any) => [c.id, c]));
      expect(byIdAnon.get("fc-pub").count).toBe(2);
      expect(byIdAnon.get("fc-priv").count).toBe(0); // ZERO leak to anon!
      expect(byIdAnon.get("fc-shared").count).toBe(1);
      expect(byIdAnon.get("fc-shared").singleDocument).toBe("qr-shared-1");
      // whova-private Questionnaire must NEVER leak!
      expect(fcAnon.json.forms.map((f: any) => f.id)).toEqual(["q-pub"]);
      expect(fcAnon.json.forms[0].item).toBeUndefined(); // slim projection strips Questionnaire.item

      // Alice sees ONLY her own private response (count = 1), NOT Bob's!
      const fcAlice = await call("Basic/$form-collections?templates=collections", alice);
      const byIdAlice = new Map<string, any>(fcAlice.json.collections.map((c: any) => [c.id, c]));
      expect(byIdAlice.get("fc-priv").count).toBe(1);

      // Carol (author/manager of fc-priv) sees BOTH private responses (count = 2)!
      const fcManager = await call("Basic/$form-collections?templates=collections", manager);
      const byIdManager = new Map<string, any>(fcManager.json.collections.map((c: any) => [c.id, c]));
      expect(byIdManager.get("fc-priv").count).toBe(2);

      // templates=only skips collections
      const tmplOnly = await call("Basic/$form-collections?templates=only");
      expect(tmplOnly.status).toBe(200);
      expect(tmplOnly.json.collections).toBeUndefined();
      expect(tmplOnly.json.forms.map((f: any) => f.id)).toEqual(["q-pub"]);

      // 3. $meeting-counts: exact counts with RLS isolation
      const mcAnon = await call("Basic/$meeting-counts");
      expect(mcAnon.status).toBe(200);
      expect(mcAnon.json.counts["whova-ev-septw-202609"]).toEqual({ sessions: 1, slides: 1, videos: 1 });

      const mcAlice = await call("Basic/$meeting-counts", alice);
      expect(mcAlice.status).toBe(200);
      expect(mcAlice.json.counts["whova-ev-septw-202609"]).toEqual({ sessions: 2, slides: 1, videos: 1 });

      // 4. Rejects bad params & bearer auth
      expect((await call("Composition/$structured-pages?foo=1")).status).toBe(400);
      expect((await call("Basic/$form-collections?home=../bad")).status).toBe(400);
      expect((await call("Basic/$form-collections?templates=bogus")).status).toBe(400);
      const bearerRes = await service.handle(
        new Request(`${BASE}/Composition/$structured-pages`, { headers: { authorization: "Bearer stoke_x.y" } }),
      );
      expect(bearerRes.status).toBe(401);
    } finally {
      await db.close();
    }
  });
});
