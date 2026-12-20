import { describe, expect, test } from "bun:test";
import { createWikiOps } from "./wikiOps";
import { compositionToPage, draftComposition, markdownToSections, pageComposition, sectionsToMarkdown } from "../wiki/model";
import { applyData, dataOn, richFieldUrl, structuredToSections, type StructuredData } from "../wiki/structured";
import { verifyDocument } from "../wiki/structuredWrite";
import { EXT_FORM } from "../forms/model";
import { stampPage } from "../blocks/stamp";
import type { Write } from "./writeRules";

function makeStore() {
  const resources = new Map<string, any>();
  const history = new Map<string, any>();
  const transforms: { doc: string; changed: boolean }[] = [];

  const put = (res: any, versionId?: string) => {
    const prev = resources.get(`${res.resourceType}/${res.id}`);
    const v = versionId ?? String((Number(prev?.meta?.versionId ?? "0") || 0) + 1);
    const stored = { ...structuredClone(res), meta: { ...(res.meta ?? {}), versionId: v } };
    resources.set(`${res.resourceType}/${res.id}`, stored);
    history.set(`${res.resourceType}/${res.id}/_history/${v}`, stored);
    return stored;
  };

  let nextSendError: { status: number; message: string } | undefined;
  const setSendError = (err?: { status: number; message: string }) => { nextSendError = err; };

  const ops = createWikiOps({
    store: {} as any,
    cache: {} as any,
    cacheOn: false,
    outlineJson: async () => "[]",
    sign: (v: string) => v,
    publicBase: () => "http://localhost",
    read: async (path: string) => {
      if (path.startsWith("Composition?link-target=")) {
        const target = decodeURIComponent(path.split("link-target=")[1].split("&")[0]);
        const hits = [...resources.values()].filter(
          (r) => r.resourceType === "Composition" && JSON.stringify(r).includes(target),
        );
        return { resourceType: "Bundle", entry: hits.map((resource) => ({ resource })) };
      }
      if (path.includes("/_history/")) return structuredClone(history.get(path));
      return structuredClone(resources.get(path));
    },
    readCached: async (path: string) => structuredClone(resources.get(path)),
    stampPage: async (c: any, prev?: any) => stampPage(c, { person: (h) => h, links: [], prev }),
    fhirResponse: (body: any, status: number, headers?: Headers) =>
      new Response(JSON.stringify(body), { status, headers }),
    getPipeline: () =>
      ({
        send: async (writes: Write[]) => {
          if (nextSendError) {
            const err = nextSendError;
            nextSendError = undefined;
            return Response.json(
              { resourceType: "OperationOutcome", issue: [{ diagnostics: err.message }] },
              { status: err.status },
            );
          }
          let last: any;
          for (const w of writes) {
            if (w.method === "PUT" && w.type && w.id && w.resource) {
              const cur = resources.get(`${w.type}/${w.id}`);
              if (w.ifMatch && cur && `W/"${cur.meta.versionId}"` !== w.ifMatch) {
                return Response.json(
                  { resourceType: "OperationOutcome", issue: [{ diagnostics: "Version conflict" }] },
                  { status: 412 },
                );
              }
              last = put({ ...w.resource, id: w.id });
            }
          }
          return Response.json(last ?? {}, { status: 200 });
        },
        check: async () => {},
      }) as any,
    getLive: () =>
      ({
        docs: {
          contributorsOf: () => [],
          published: () => {},
          transformLiveMarkdown: (doc: string, fn: (md: string) => string) => {
            transforms.push({ doc, changed: fn("- [ ] @alice Check") !== "- [ ] @alice Check" });
            return true;
          },
        },
      }) as any,
    getAgents: () => ({}) as any,
  });

  return { ops, put, resources, transforms, setSendError };
}

describe("wikiOps R3 regressions (C2, H2, H4)", () => {
  test("C2: docPersist 3-way merges external draft changes instead of reverting them, and never recreates a deleted draft", async () => {
    const { ops, put, resources } = makeStore();
    const page = put(
      { ...pageComposition({ space: "g-1", title: "Plan", sections: markdownToSections("- [ ] @alice Ship\nNotes") }), id: "p1" },
      "1",
    );
    const d1 = put(
      draftComposition(page, { title: "Plan", sections: markdownToSections("- [ ] @alice Ship\nNotes") }),
      "1",
    );
    // External $tick updates draft to v2 while the live room's snap.base is still v1
    put(
      draftComposition(page, { title: "Plan", sections: markdownToSections("- [x] @alice Ship\nNotes") }, d1),
      "2",
    );

    const res = await ops.docPersist("Composition/p1-draft", {
      title: "Plan",
      markdown: "- [ ] @alice Ship\nNotes + room typing",
      structured: null,
      base: "Composition/p1-draft/_history/1",
      lineage: "lin-1",
      contributors: ["alice"],
      actor: { practitioner: "alice", method: "picked" },
    });

    expect(res?.base).toBe("Composition/p1-draft/_history/3");
    expect(res?.mergedMarkdown).toBe("- [x] @alice Ship\nNotes + room typing");
    const saved = resources.get("Composition/p1-draft");
    expect(sectionsToMarkdown(compositionToPage(saved).sections).trim()).toBe("- [x] @alice Ship\nNotes + room typing");

    // If the draft is deleted (discarded), an in-flight persist with a draft base MUST NOT recreate it
    resources.delete("Composition/p1-draft");
    const afterDelete = await ops.docPersist("Composition/p1-draft", {
      title: "Plan",
      markdown: "Should not resurrect",
      structured: null,
      base: "Composition/p1-draft/_history/3",
      lineage: "lin-1",
      contributors: ["alice"],
      actor: { practitioner: "alice", method: "picked" },
    });
    expect(afterDelete).toBeUndefined();
    expect(resources.get("Composition/p1-draft")).toBeUndefined();
  });

  test("H2: docPersist attaches HTTP status to thrown errors so docs.ts can classify retryable vs non-retryable", async () => {
    const { ops, put, setSendError } = makeStore();
    put({ ...pageComposition({ space: "g-1", title: "Plan", sections: markdownToSections("Hello") }), id: "p1" }, "1");
    setSendError({ status: 403, message: "Forbidden" });

    let caught: any;
    try {
      await ops.docPersist("Composition/p1-draft", {
        title: "Plan",
        markdown: "Hello world",
        structured: null,
        base: "Composition/p1/_history/1",
        lineage: "lin-1",
        contributors: ["alice"],
        actor: { practitioner: "alice", method: "picked" },
      });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(caught.status).toBe(403);
  });

  test("H4 + C2: $tick and $rename update structured prose answers, regenerate sections matching verifyDocument, and notify live rooms", async () => {
    const { ops, put, resources, transforms } = makeStore();
    const questionnaire = put(
      {
        resourceType: "Questionnaire",
        id: "wg-minutes",
        url: "http://example.org/Questionnaire/wg-minutes",
        version: "1",
        status: "active",
        extension: [{ url: EXT_FORM.owner, valueReference: { reference: "Practitioner/alice" } }],
        useContext: [{ code: { code: "focus" }, valueReference: { reference: "Group/g-1" } }],
        item: [
          {
            linkId: "notes",
            text: "Notes",
            type: "text",
            extension: [{ url: richFieldUrl, valueBoolean: true }],
          },
        ],
      },
      "1",
    );
    const makeStructured = (notes: string, status: "completed" | "in-progress") => {
      const data: StructuredData = {
        form: "wg-minutes",
        qr: {
          resourceType: "QuestionnaireResponse",
          id: "page-answers",
          status,
          questionnaire: `${questionnaire.url}|1`,
          item: [
            {
              linkId: "notes",
              text: "Notes",
              extension: [{ url: richFieldUrl, valueBoolean: true }],
              answer: [{ valueString: notes }],
            },
          ],
        },
      };
      return data;
    };

    const data = makeStructured("See [[Old Plan]]\n- [ ] @alice Check", "completed");
    const rawPage = stampPage(
      applyData(
        { ...pageComposition({ space: "g-1", title: "Minutes", sections: structuredToSections(data, "", ""), structured: data }), id: "m1" },
        data,
      ),
      { person: (h) => h, links: [{ type: "links to", target: "Composition/plan-1", text: "Old Plan" }] },
    );
    const page = put(rawPage, "1");

    // 1. $tick on structured page updates prose answer + regenerates sections + calls transformLiveMarkdown
    const actionId = page.extension.find((e: any) => e.url.endsWith("/action-item"))
      .extension.find((e: any) => e.url === "id").valueString;
    const tickRes = await ops.tickItem(
      "m1",
      {
        resourceType: "Parameters",
        parameter: [
          { name: "item", valueString: actionId },
          { name: "done", valueBoolean: true },
        ],
      },
      { practitioner: "alice", method: "picked" },
    );
    expect(tickRes.status).toBe(200);
    const tickedPage = resources.get("Composition/m1");
    expect(dataOn(tickedPage)?.qr.item?.[0]?.answer?.[0]?.valueString).toBe("See [[Old Plan]]\n- [x] @alice Check");
    await verifyDocument(tickedPage, page, page, async (p) => resources.get(p));
    expect(transforms.some((t) => t.doc === "Composition/m1-draft" && t.changed)).toBe(true);

    // 2. $rename on structured page updates prose answer + regenerates sections passing verifyDocument
    put({ ...pageComposition({ space: "g-1", title: "New Roadmap", sections: markdownToSections("Target") }), id: "plan-1" }, "1");
    const renameRes = await ops.renamePages(
      "plan-1",
      {
        resourceType: "Parameters",
        parameter: [{ name: "title", valueString: "Old Plan" }],
      },
      { practitioner: "alice", method: "picked" },
    );
    expect(renameRes.status).toBe(200);
    const renamedPage = resources.get("Composition/m1");
    expect(dataOn(renamedPage)?.qr.item?.[0]?.answer?.[0]?.valueString).toBe("See [[New Roadmap]]\n- [x] @alice Check");
    await verifyDocument(renamedPage, tickedPage, tickedPage, async (p) => resources.get(p));
  });
});
