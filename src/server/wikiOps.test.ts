import { describe, expect, test } from "bun:test";
import { createWikiOps } from "./wikiOps";
import { compositionToPage, draftComposition, markdownToSections, pageComposition, sectionsToMarkdown } from "../wiki/model";
import { applyData, dataOn, richFieldUrl, structuredToSections, type StructuredData } from "../wiki/structured";
import { verifyDocument } from "../wiki/structuredWrite";
import { EXT_FORM } from "../forms/model";
import { stampPage } from "../blocks/stamp";
import { EXT_ACTION } from "../blocks/checklist";
import { docService, type Docs } from "../live/server/docs";
import { EXT_PAGE } from "../wiki/model";
import { Denied } from "./auth";
import type { Write } from "./writeRules";
import * as Y from "yjs";
import { WS_SYNC_STEP1, WS_SYNC_STEP2, WS_SYNC_UPDATE, decodeWsFrame, encodeWsMeta, encodeWsSync } from "../live/doc";

function makeStore(opts: { docs?: () => any; beforeSend?: () => void; openRoom?: boolean; mayWrite?: () => boolean; onRead?: (path: string) => void | Promise<void> } = {}) {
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
      const found = structuredClone(resources.get(path));
      await opts.onRead?.(path);
      return found;
    },
    readCached: async (path: string) => structuredClone(resources.get(path)),
    stampPage: async (c: any, prev?: any) => stampPage(c, { person: (h) => h, links: [], prev }),
    fhirResponse: (body: any, status: number, headers?: Headers) =>
      new Response(JSON.stringify(body), { status, headers }),
    getPipeline: () =>
      ({
        send: async (writes: Write[]) => {
          opts.beforeSend?.();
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
        check: async () => { if (opts.mayWrite && !opts.mayWrite()) throw new Denied(403, "Out of this token's scope"); },
      }) as any,
    getLive: () =>
      ({
        docs: opts.docs?.() ?? {
          contributorsOf: () => [],
          published: () => {},
          session: (doc: string) => (opts.openRoom ? { doc } : undefined),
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

describe("wikiOps Cycle 2 regressions", () => {
  const actor = { practitioner: "alice", method: "picked" as const };
  const tick = (item: string, done = true) => ({
    resourceType: "Parameters",
    parameter: [{ name: "item", valueString: item }, { name: "done", valueBoolean: done }],
  });
  const markdownOf = (c: any) => sectionsToMarkdown(compositionToPage(c).sections).trim();
  const action = (text: string) => ({
    url: EXT_ACTION,
    extension: [{ url: "id", valueString: "item-1" }, { url: "text", valueString: text }, { url: "done", valueBoolean: false }],
  });

  type Answers = { notes?: string; tags?: string[] };
  const form = {
    resourceType: "Questionnaire", id: "wg-minutes", url: "http://example.org/Questionnaire/wg-minutes", version: "1", status: "active",
    item: [
      { linkId: "notes", text: "Notes", type: "text" },
      { linkId: "tags", text: "Tags", type: "string", repeats: true },
      { linkId: "status", text: "Status", type: "choice" },
    ],
  };
  const answers = ({ notes = "Notes", tags = [], status }: Answers & { status?: string } = {}): StructuredData => ({
    form: "wg-minutes",
    qr: {
      resourceType: "QuestionnaireResponse", id: "page-answers", status: "in-progress", questionnaire: `${form.url}|1`,
      item: [
        { linkId: "notes", text: "Notes", extension: [{ url: richFieldUrl, valueBoolean: true }], answer: [{ valueString: notes }] },
        { linkId: "tags", text: "Tags", ...(tags.length ? { answer: tags.map((valueString) => ({ valueString })) } : {}) },
        { linkId: "status", text: "Status", ...(status ? { answer: [{ valueString: status }] } : {}) },
      ],
    },
  });
  const BEFORE = "- [ ] Before box\n\n", AFTER = "\n\n- [ ] After box\n";
  const structuredPage = (data: StructuredData, before = BEFORE, after = AFTER) =>
    applyData({ ...pageComposition({ space: "g-1", title: "Minutes", sections: structuredToSections(data, before, after) }), id: "m1" }, data);
  const structuredDraft = (page: any, data: StructuredData, before = BEFORE, after = AFTER) =>
    draftComposition(page, { title: "Minutes", sections: structuredToSections(data, before, after), structured: data });

  /** A live room over the same store, with one open (in-memory) editor. */
  async function liveRoom(store: ReturnType<typeof makeStore>, doc: string, saveMaxMs = 10): Promise<Docs> {
    const docs = docService({
      publish: () => {},
      facts: { cached: async () => ({ name: [{ text: "Alice" }] }) } as any,
      mayWrite: async () => undefined,
      seed: store.ops.docSeed,
      persist: store.ops.docPersist,
      saveIdleMs: 5,
      saveMaxMs,
    });
    await docs.ws.upgrade(new Request(`http://x/ws/doc/${encodeURIComponent(doc)}`), { upgrade: () => true } as any, actor);
    docs.ws.handlers.open({ data: { kind: "doc", doc, session: "tab-00001", principal: actor, whoName: "Alice" }, send() {}, close() {} } as any);
    return docs;
  }
  const settle = async (docs: Docs, doc: string) => {
    for (let i = 0; i < 100; i++) {
      await Bun.sleep(5);
      if (!docs.session(doc)?.dirty) return Bun.sleep(5);
    }
    throw new Error("The room never saved");
  };

  test("Probe 4: $tick reaches an active draft whose action index no longer holds the item", async () => {
    let docs!: Docs;
    const store = makeStore({ docs: () => docs });
    const page = store.put({
      ...pageComposition({ space: "g-1", title: "Plan", sections: markdownToSections("Intro\n\n- [ ] Action alpha") }),
      id: "p1", extension: [action("Action alpha")],
    });
    docs = await liveRoom(store, "Composition/p1-draft");
    docs.transformLiveMarkdown("Composition/p1-draft", (md) => "LIVE " + md, actor);
    await settle(docs, "Composition/p1-draft");
    // As the proxy's stamp does: nobody is named, so the draft has no such action item.
    const draft = store.resources.get("Composition/p1-draft");
    store.put({ ...draft, extension: draft.extension.filter((e: any) => e.url !== EXT_ACTION) });

    // Typing that isn't saved yet when the tick arrives.
    docs.transformLiveMarkdown("Composition/p1-draft", (md) => md.replace("Intro", "Intro typed"), actor);
    const res = await store.ops.tickItem("p1", tick("item-1"), actor);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-stoke-tick-draft")).toBe("ticked");
    expect(docs.session("Composition/p1-draft")!.text).toContain("- [x] Action alpha");
    await settle(docs, "Composition/p1-draft");
    expect(markdownOf(store.resources.get("Composition/p1"))).toBe("Intro\n\n- [x] Action alpha");
    expect(markdownOf(store.resources.get("Composition/p1-draft"))).toBe("LIVE Intro typed\n\n- [x] Action alpha");
    expect(page.id).toBe("p1");
    await docs.stop();
  });

  test("$tick reads again when an autosave of the draft lands before its write", async () => {
    let race: (() => void) | undefined;
    const store = makeStore({ beforeSend: () => { const r = race; race = undefined; r?.(); } });
    const page = store.put({
      ...pageComposition({ space: "g-1", title: "Plan", sections: markdownToSections("- [ ] Action alpha") }), id: "p1", extension: [action("Action alpha")],
    });
    const save = (md: string) => store.put(draftComposition(page, { title: "Plan", sections: markdownToSections(md) }));
    save("- [ ] Action alpha");
    race = () => { save("- [ ] Action alpha\n\nAutosaved"); };
    expect((await store.ops.tickItem("p1", tick("item-1"), actor)).status).toBe(200);
    expect(markdownOf(store.resources.get("Composition/p1-draft"))).toBe("- [x] Action alpha\n\nAutosaved");
  });

  for (const [region, text] of [["before", "Before box"], ["field", "Field box"], ["after", "After box"]]) {
    test(`H5: a tick ${region === "field" ? "in" : region} the form survives live typing and autosave`, async () => {
      let docs!: Docs;
      const store = makeStore({ docs: () => docs });
      store.put(form);
      const data = answers({ notes: "Notes\n- [ ] Field box" });
      const page = store.put({ ...structuredPage(data), extension: [...structuredPage(data).extension, action(text)] });
      store.put(structuredDraft(page, data));
      docs = await liveRoom(store, "Composition/m1-draft");
      expect((await store.ops.tickItem("m1", tick("item-1"), actor)).status).toBe(200);
      docs.transformLiveMarkdown("Composition/m1-draft", (md) => md.replace("Notes", "Notes typed"), actor);
      await settle(docs, "Composition/m1-draft");
      const md = markdownOf(store.resources.get("Composition/m1-draft"));
      expect(md).toContain(`- [x] ${text}`);
      expect(md.match(/\[x\]/g)).toHaveLength(1);
      expect(md.match(/ box/g)).toHaveLength(3);
      expect(md).toContain("Notes typed");
      await docs.stop();
    });
  }

  test("H5: docPersist merges external edits around the form, and returns them for the room", async () => {
    const { ops, put, resources } = makeStore();
    put(form);
    const page = put(structuredPage(answers()));
    put(structuredDraft(page, answers()));
    put(structuredDraft(page, answers(), BEFORE.replace("[ ]", "[x]"), AFTER.replace("box", "box, renamed")));
    const res = await ops.docPersist("Composition/m1-draft", {
      title: "Minutes", markdown: "", structured: answers({ notes: "Typed" }), before: BEFORE, after: AFTER,
      base: "Composition/m1-draft/_history/1", lineage: "lin-00001", contributors: ["alice"], actor,
    });
    expect(res?.mergedBefore).toContain("- [x] Before box");
    expect(res?.mergedAfter).toContain("- [ ] After box, renamed");
    const md = markdownOf(resources.get("Composition/m1-draft"));
    expect(md).toContain("- [x] Before box");
    expect(md).toContain("After box, renamed");
    expect(md).toContain("Typed");
  });

  test("H4: docPersist keeps both first answers to a repeating field, and one to a scalar field", async () => {
    const { ops, put, resources } = makeStore();
    put(form);
    const page = put(structuredPage(answers()));
    put(structuredDraft(page, answers()));
    put(structuredDraft(page, answers({ tags: ["A"], status: "draft" })));
    await ops.docPersist("Composition/m1-draft", {
      title: "Minutes", markdown: "", structured: answers({ tags: ["B"], status: "final" }), before: BEFORE, after: AFTER,
      base: "Composition/m1-draft/_history/1", lineage: "lin-00001", contributors: ["alice"], actor,
    });
    const items = dataOn(resources.get("Composition/m1-draft"))!.qr.item;
    expect(items[1].answer).toEqual([{ valueString: "A" }, { valueString: "B" }]);
    expect(items[2].answer).toEqual([{ valueString: "final" }]);
  });

  test("the room's own earlier save is its ancestor: typing saved by a checkpoint is not merged in twice", async () => {
    const { ops, put } = makeStore();
    const page = put({ ...pageComposition({ space: "g-1", title: "Plan", sections: markdownToSections("- [ ] @alice Ship") }), id: "p1" });
    const draft = (md: string, lineage?: string) => {
      const c = draftComposition(page, { title: "Plan", sections: markdownToSections(md) });
      return put({ ...c, extension: [...c.extension, ...(lineage ? [{ url: EXT_PAGE.lineage, valueString: lineage }] : [])] });
    };
    draft("- [ ] @alice Ship");
    draft("- [ ] @alice Ship\nhello", "lin-00001"); // an explicit checkpoint the room hasn't heard of
    const snap = {
      title: "Plan", markdown: "- [ ] @alice Ship\nhello there", structured: null,
      base: "Composition/p1-draft/_history/1", lineage: "lin-00001", contributors: ["alice"], actor,
    };
    draft("- [x] @alice Ship\nhello"); // then a tick by someone else
    const res = await ops.docPersist("Composition/p1-draft", snap);
    expect(res?.mergedMarkdown).toBe("- [x] @alice Ship\nhello there");
  });

  const stamped = (c: any, lineage: string) => ({ ...c, extension: [...(c.extension ?? []), { url: EXT_PAGE.lineage, valueString: lineage }] });
  const textPage = (md: string) => ({ ...pageComposition({ space: "g-1", title: "Plan", sections: markdownToSections(md) }), id: "p1" });

  test("C3 H3: an autosave that started before an editor's own newer save doesn't undo it", async () => {
    const { ops, put, resources } = makeStore();
    put(form);
    const page = put(structuredPage(answers()));
    put(structuredDraft(page, answers({ tags: ["x"] })));
    put(stamped(structuredDraft(page, answers({ notes: "Notes, checked", tags: ["x", "saved"] }), BEFORE.replace("[ ]", "[x]")), "lin-00001"));
    const snap = {
      title: "Minutes", markdown: "", structured: answers({ notes: "Notes", tags: ["x"] }), before: BEFORE, after: AFTER,
      base: "Composition/m1-draft/_history/1", lineage: "lin-00001", contributors: ["alice"], actor,
    };
    // A live room is asked for a newer snapshot, and nothing is written.
    expect((await ops.docPersist("Composition/m1-draft", { ...snap, seen: null }))?.stale).toBe("Composition/m1-draft/_history/2");
    expect(resources.get("Composition/m1-draft").meta.versionId).toBe("2");
    // Without one, its changes are kept.
    await ops.docPersist("Composition/m1-draft", { ...snap, structured: answers({ tags: ["x", "typed"] }) });
    const saved = resources.get("Composition/m1-draft");
    expect(markdownOf(saved)).toContain("- [x] Before box");
    expect(dataOn(saved)!.qr.item[0].answer).toEqual([{ valueString: "Notes, checked" }]);
    expect(dataOn(saved)!.qr.item[1].answer.map((a: any) => a.valueString).sort()).toEqual(["saved", "typed", "x"]);
    // Text removed after that save was seen stays removed.
    await ops.docPersist("Composition/m1-draft", { ...snap, base: "Composition/m1-draft/_history/1", seen: "Composition/m1-draft/_history/3" });
    expect(dataOn(resources.get("Composition/m1-draft"))!.qr.item[0].answer).toEqual([{ valueString: "Notes" }]);
  });

  for (const when of ["before", "during"]) {
    test(`C3 H3: a live room keeps a checkpoint saved ${when} its write, and later deletions`, async () => {
      let docs!: Docs, page: any, armed = false;
      const DOC = "Composition/p1-draft";
      const checkpoint = () => {
        if (!armed) return;
        armed = false;
        // As the browser does: its typing reaches the room first, then its own save is stored.
        docs.transformLiveMarkdown(DOC, (md) => md.trimEnd() + " more", actor);
        store.put(stamped(draftComposition(page, { title: "Plan", sections: markdownToSections("Intro typed more") }), docs.session(DOC)!.lineage));
      };
      const store = makeStore({
        docs: () => docs,
        onRead: async (path) => { if (when === "before" && path === "Composition/p1") checkpoint(); },
        beforeSend: () => { if (when === "during") checkpoint(); },
      });
      page = store.put(textPage("Intro"));
      store.put(draftComposition(page, { title: "Plan", sections: markdownToSections("Intro") }));
      docs = await liveRoom(store, DOC);
      armed = true;
      docs.transformLiveMarkdown(DOC, (md) => md.trimEnd() + " typed", actor);
      await settle(docs, DOC);
      expect(armed).toBe(false);
      expect(markdownOf(store.resources.get(DOC))).toBe("Intro typed more");
      expect(docs.session(DOC)!.text.trim()).toBe("Intro typed more");
      store.put(stamped(draftComposition(page, { title: "Plan", sections: markdownToSections("Intro typed more") }), docs.session(DOC)!.lineage));
      docs.transformLiveMarkdown(DOC, (md) => md.replace(" more", ""), actor);
      await settle(docs, DOC);
      expect(markdownOf(store.resources.get(DOC))).toBe("Intro typed");
      await docs.stop();
    });
  }

  describe("C4 H3: an editor's own save is stored before its typing reaches the room", () => {
    const DOC = "Composition/p1-draft";
    /** A room holding "Intro typed" whose autosave meets a newer save of "Intro typed more". */
    async function race(when: "before" | "during", opts: { text?: string; room?: string; saved?: string; saveMaxMs?: number; onStored?: (r: any) => void } = {}) {
      let docs!: Docs, page: any, armed = false;
      const frames: any[] = [], closed: number[] = [];
      const r: any = { frames, closed };
      const checkpoint = () => {
        if (!armed) return;
        armed = false;
        r.update = (() => {
          const copy = new Y.Doc();
          Y.applyUpdate(copy, r.state());
          const before = Y.encodeStateVector(copy);
          const body = copy.getText("markdown");
          body.insert(body.toString().trimEnd().length, " more");
          return Y.encodeStateAsUpdate(copy, before);
        })();
        r.lineage = docs.session(DOC)!.lineage;
        store.put(stamped(draftComposition(page, { title: "Plan", sections: markdownToSections(opts.saved ?? "Intro typed more") }), r.lineage));
        opts.onStored?.(r);
      };
      const store = makeStore({
        docs: () => docs,
        onRead: async (path) => { if (when === "before" && path === "Composition/p1") checkpoint(); },
        beforeSend: () => { if (when === "during") checkpoint(); },
      });
      page = store.put(textPage(opts.text ?? "Intro"));
      store.put(draftComposition(page, { title: "Plan", sections: markdownToSections(opts.text ?? "Intro") }));
      docs = await liveRoom(store, DOC, opts.saveMaxMs);
      r.ws = { data: { kind: "doc", doc: DOC, session: "tab-00002", principal: actor, whoName: "Alice" }, send: (b: Uint8Array) => frames.push(decodeWsFrame(b)), close: (c: number) => closed.push(c) };
      docs.ws.handlers.open(r.ws);
      r.state = () => {
        frames.length = 0;
        docs.ws.handlers.message(r.ws, encodeWsSync(WS_SYNC_STEP1, Y.encodeStateVector(new Y.Doc())) as any);
        return frames.find((f) => f.kind === "sync" && f.subtag === WS_SYNC_STEP2).payload;
      };
      r.send = (f: Uint8Array) => docs.ws.handlers.message(r.ws, f as any);
      armed = true;
      docs.transformLiveMarkdown(DOC, () => opts.room ?? "Intro typed", actor);
      for (let i = 0; i < 100 && armed; i++) await Bun.sleep(2);
      expect(armed).toBe(false);
      return Object.assign(r, { docs, store, saved: () => markdownOf(store.resources.get(DOC)), version: () => store.resources.get(DOC).meta.versionId });
    }
    const gone = async (docs: Docs) => { for (let i = 0; i < 100 && docs.session(DOC); i++) await Bun.sleep(5); };

    for (const when of ["before", "during"] as const) {
      test(`typing that never arrives is not undone (saved ${when} the autosave)`, async () => {
        const r = await race(when);
        await gone(r.docs);
        expect(r.saved()).toBe("Intro typed more");
        // Its editors open the saved draft anew, so typing that still arrives isn't added twice.
        expect(r.docs.session(DOC)).toBeUndefined();
        expect(r.closed).toEqual([1012]);
        await r.docs.stop();
      });

      test(`typing that arrives late is saved once (saved ${when} the autosave)`, async () => {
        const r = await race(when, { saveMaxMs: 1000 });
        await Bun.sleep(30);
        expect([r.saved(), r.version()]).toEqual(["Intro typed more", "2"]);
        r.send(encodeWsSync(WS_SYNC_UPDATE, r.update));
        await settle(r.docs, DOC);
        expect(r.saved()).toBe("Intro typed more");
        expect(r.docs.session(DOC)?.lineage).toBe(r.lineage);
        await r.docs.stop();
      });
    }

    test("what others typed meanwhile is kept, and text the save removed stays removed", async () => {
      const r = await race("before", { text: "First part.\n\nSecond part", room: "Title\n\nFirst part.\n\nSecond part typed", saved: "Second part typed more" });
      await gone(r.docs);
      expect(r.saved()).toBe("Title\n\nSecond part typed more");
      await r.docs.stop();
    });

    test("once nobody is connected, both are saved at once", async () => {
      const r = await race("before", { saveMaxMs: 60_000 });
      for (const ws of [r.ws, { ...r.ws, data: { ...r.ws.data, session: "tab-00001" } }]) r.docs.ws.handlers.close(ws);
      await r.docs.stop();
      expect(r.saved()).toBe("Intro typed more");
    });

    test("text removed after its editor reported the save stays removed; a report without its typing doesn't count", async () => {
      const r = await race("before", { saveMaxMs: 1000 });
      const report = encodeWsMeta({ type: "checkpoint", base: DOC + "/_history/2" });
      // Refused typing, so the report proves nothing.
      r.send(encodeWsSync(WS_SYNC_UPDATE, new Uint8Array([255, 255, 255])));
      r.send(report);
      await Bun.sleep(30);
      expect([r.saved(), r.version()]).toEqual(["Intro typed more", "2"]);
      // The full sync has it. It is removed again before the next autosave.
      r.send(encodeWsSync(WS_SYNC_STEP2, r.update));
      r.docs.transformLiveMarkdown(DOC, (md: string) => md.replace(" more", ""), actor);
      r.send(report);
      await settle(r.docs, DOC);
      expect(r.saved()).toBe("Intro typed");
      expect(r.docs.session(DOC)).toBeDefined();
      await r.docs.stop();
    });

    test("a form's late save keeps both sides' answers and text", async () => {
      const { ops, put, resources } = makeStore();
      put(form);
      const page = put(structuredPage(answers()));
      put(structuredDraft(page, answers({ tags: ["x"], status: "draft" })));
      put(stamped(structuredDraft(page, answers({ notes: "Notes typed more", tags: ["x", "saved"], status: "final" }), BEFORE.replace("[ ]", "[x]")), "lin-00001"));
      const snap = {
        title: "Minutes", markdown: "", structured: answers({ notes: "Notes typed", tags: ["x", "room"], status: "review" }), before: BEFORE, after: AFTER,
        base: "Composition/m1-draft/_history/1", seen: null, lineage: "lin-00001", contributors: ["alice"], actor,
      };
      expect((await ops.docPersist("Composition/m1-draft", { ...snap, seen: "Composition/m1-draft/_history/99" }))?.stale).toBeDefined();
      expect((await ops.docPersist("Composition/m1-draft", { ...snap, late: true }))?.late).toBe(true);
      const saved = resources.get("Composition/m1-draft"), items = dataOn(saved)!.qr.item;
      expect(markdownOf(saved)).toContain("- [x] Before box");
      expect(items[0].answer).toEqual([{ valueString: "Notes typed more" }]);
      expect(items[1].answer.map((a: any) => a.valueString).sort()).toEqual(["room", "saved", "x"]);
      expect(items[2].answer).toEqual([{ valueString: "final" }]);
    });

    test("C5 H-02: a saved reorder of a form's answers isn't overwritten by a room that lacks it", async () => {
      const { ops, put, resources } = makeStore();
      put(form);
      const page = put(structuredPage(answers()));
      put(structuredDraft(page, answers({ tags: ["a", "b"] })));
      put(stamped(structuredDraft(page, answers({ tags: ["b", "a"] })), "lin-00001"));
      const snap = {
        title: "Minutes", markdown: "", structured: answers({ tags: ["a", "b", "room"] }), before: BEFORE, after: AFTER,
        base: "Composition/m1-draft/_history/1", seen: null, lineage: "lin-00001", contributors: ["alice"], actor,
      };
      expect((await ops.docPersist("Composition/m1-draft", snap))?.stale).toBe("Composition/m1-draft/_history/2");
      expect((await ops.docPersist("Composition/m1-draft", { ...snap, late: true }))?.late).toBe(true);
      const tags = dataOn(resources.get("Composition/m1-draft"))!.qr.item.find((i: any) => i.linkId === "tags");
      expect(tags.answer.map((a: any) => a.valueString)).toEqual(["b", "a", "room"]);
    });

    test("C6 H-02: a late save keeps the saved reorder and the room's own", async () => {
      const { ops, put, resources } = makeStore();
      put(form);
      const page = put(structuredPage(answers()));
      put(structuredDraft(page, answers({ tags: ["a", "b", "c", "d"] })));
      put(stamped(structuredDraft(page, answers({ tags: ["b", "a", "c", "d"] })), "lin-00001"));
      await ops.docPersist("Composition/m1-draft", {
        title: "Minutes", markdown: "", structured: answers({ tags: ["a", "b", "d", "c"] }), before: BEFORE, after: AFTER,
        base: "Composition/m1-draft/_history/1", seen: null, late: true, lineage: "lin-00001", contributors: ["alice"], actor,
      });
      const tags = dataOn(resources.get("Composition/m1-draft"))!.qr.item.find((i: any) => i.linkId === "tags");
      expect(tags.answer.map((a: any) => a.valueString)).toEqual(["b", "a", "d", "c"]);
    });

    test("a room's own save whose answer was lost doesn't bring back text removed since", async () => {
      const { ops, put, resources } = makeStore();
      const page = put(textPage("Intro"));
      put(draftComposition(page, { title: "Plan", sections: markdownToSections("Intro") }));
      put(stamped(draftComposition(page, { title: "Plan", sections: markdownToSections("Intro typed more") }), "lin-00001"));
      const held = { title: "Plan", markdown: "Intro typed more", structured: null };
      const res = await ops.docPersist(DOC, { ...held, markdown: "Intro typed", base: DOC + "/_history/1", seen: null, held: [held], lineage: "lin-00001", contributors: ["alice"], actor });
      expect(res?.stale).toBeUndefined();
      expect(markdownOf(resources.get(DOC))).toBe("Intro typed");
    });
  });

  test("C3 L1: an autosave never undoes a conversion made outside the room; the room reopens as a form", async () => {
    const closed: number[] = [];
    let docs!: Docs;
    const store = makeStore({ docs: () => docs });
    store.put(form);
    const page = store.put({ ...textPage("Intro"), id: "m1" });
    store.put(draftComposition(page, { title: "Plan", sections: markdownToSections("Intro") }));
    const DOC = "Composition/m1-draft";
    docs = await liveRoom(store, DOC);
    docs.ws.handlers.open({ data: { kind: "doc", doc: DOC, session: "tab-00002", principal: actor, whoName: "Alice" }, send() {}, close: (c: number) => closed.push(c) } as any);
    const form2 = store.put(structuredDraft(page, answers({ notes: "Converted" })));
    docs.transformLiveMarkdown(DOC, (md) => md + " typed", actor);
    for (let i = 0; i < 100 && docs.session(DOC); i++) await Bun.sleep(5);
    expect(docs.session(DOC)).toBeUndefined();
    expect(closed).toEqual([1012]);
    expect(store.resources.get(DOC)).toEqual(form2);
    await docs.stop();
  });

  test("C3 L1: a conversion made in the room itself still saves over an outside edit", async () => {
    const { ops, put, resources } = makeStore();
    put(form);
    const page = put(structuredPage(answers()));
    put(structuredDraft(page, answers()));
    put(structuredDraft(page, answers({ status: "draft" })));
    await ops.docPersist("Composition/m1-draft", {
      title: "Minutes", markdown: "Free text", structured: null,
      base: "Composition/m1-draft/_history/1", seen: null, lineage: "lin-00001", contributors: ["alice"], actor,
    });
    expect(dataOn(resources.get("Composition/m1-draft"))).toBeUndefined();
    expect(markdownOf(resources.get("Composition/m1-draft"))).toBe("Free text");
  });

  test("C3 M2/L2: $tick and $rename leave an open room alone when the token may not write its draft", async () => {
    let allowed = false;
    const { ops, put, transforms } = makeStore({ openRoom: true, mayWrite: () => allowed });
    put({ ...textPage("- [x] Action alpha"), extension: [{ ...action("Action alpha"), extension: [{ url: "id", valueString: "item-1" }, { url: "text", valueString: "Action alpha" }, { url: "done", valueBoolean: true }] }] });
    await expect(ops.tickItem("p1", tick("item-1"), actor)).rejects.toThrow("scope");
    const rename = { resourceType: "Parameters", parameter: [{ name: "title", valueString: "Old plan" }] };
    put({ ...textPage("See Composition/p1"), id: "p2" });
    await ops.renamePages("p1", rename, actor);
    expect(transforms).toEqual([]);
    allowed = true;
    await ops.tickItem("p1", tick("item-1"), actor);
    await ops.renamePages("p1", rename, actor);
    expect(transforms.map((t) => t.doc)).toEqual(["Composition/p1-draft", "Composition/p2-draft"]);
  });

  test("docSeed says which fields repeat", async () => {
    const { ops, put } = makeStore();
    put(form);
    put(structuredPage(answers()));
    expect((await ops.docSeed("Composition/m1-draft"))?.repeats).toEqual({ notes: false, tags: true, status: false });
  });

  test("C7-03: $tick and $rename preserve id/extensions on edited and untouched prose answers", async () => {
    const { ops, put, resources } = makeStore();
    put({
      ...form,
      item: [...form.item, { linkId: "other", text: "Other", type: "text" }],
    });
    put({ ...textPage("Target"), id: "p1", title: "New Title" });
    const data = answers({ notes: "- [ ] Item A\nSee [[Old Title]]" });
    data.qr.item[0].answer[0] = { id: "ans-1", valueString: "- [ ] Item A\nSee [[Old Title]]", extension: [{ url: "https://example.org/x", valueString: "keep" }] };
    data.qr.item.push({ linkId: "other", text: "Other", answer: [{ id: "ans-2", valueString: "Untouched prose", extension: [{ url: "https://example.org/y", valueString: "stay" }] }] });
    const page = structuredPage(data);
    page.extension.push(action("Item A"));
    page.relatesTo = [{ code: "appends", targetReference: { reference: "Composition/p1" } }];
    put(page);
    await ops.tickItem("m1", tick("item-1"), actor);
    const afterTick = dataOn(resources.get("Composition/m1"))!.qr.item;
    expect(afterTick[0].answer[0]).toEqual({ id: "ans-1", valueString: "- [x] Item A\nSee [[Old Title]]", extension: [{ url: "https://example.org/x", valueString: "keep" }] });
    expect(afterTick[3].answer[0]).toEqual({ id: "ans-2", valueString: "Untouched prose", extension: [{ url: "https://example.org/y", valueString: "stay" }] });
    await ops.renamePages("p1", { resourceType: "Parameters", parameter: [{ name: "title", valueString: "Old Title" }] }, actor);
    const afterRename = dataOn(resources.get("Composition/m1"))!.qr.item;
    expect(afterRename[0].answer[0]).toEqual({ id: "ans-1", valueString: "- [x] Item A\nSee [[New Title]]", extension: [{ url: "https://example.org/x", valueString: "keep" }] });
    expect(afterRename[3].answer[0]).toEqual({ id: "ans-2", valueString: "Untouched prose", extension: [{ url: "https://example.org/y", valueString: "stay" }] });
  });
});
