import { expect, test, spyOn } from "bun:test";
import { compositionToPage, EXT_PAGE } from "./model";
import { discardDraft, publishDraft } from "./draft";
import { CoSession } from "./coedit";
import { Doc } from "yjs";

const page = compositionToPage({
  id: "p",
  title: "Original",
  meta: { versionId: "1" },
});
const draft = compositionToPage({
  id: "p-draft",
  title: "Revised",
  meta: { versionId: "3" },
  extension: [
    { url: EXT_PAGE.draftOf, valueReference: { reference: "Composition/p" } },
  ],
});
const bundle = (...resources: any[]) =>
  Response.json({
    resourceType: "Bundle",
    entry: resources.map((resource) => ({ resource })),
  });
const unavailable = () => new Response("Bad Gateway", { status: 502 });

async function requests(responses: Response[], run: () => Promise<void>) {
  const sent: string[] = [];
  const stub = spyOn(globalThis, "fetch").mockImplementation((async (
    _url: unknown,
    init: RequestInit
  ) => {
    sent.push(init.method!);
    return responses.shift() ?? new Response("", { status: 500 });
  }) as typeof fetch);
  try {
    await run();
  } finally {
    stub.mockRestore();
  }
  expect(responses).toHaveLength(0);
  return sent;
}

test("a failed draft lookup or delete leaves the session open to retry", async () => {
  const session = new CoSession("p", { id: "sam", name: "Sam" });
  const sent = await requests(
    [
      unavailable(),
      bundle(draft.raw),
      unavailable(),
      unavailable(),
      bundle(draft.raw),
      new Response(null, { status: 204 }),
    ],
    async () => {
      await expect(session.discard()).rejects.toThrow("502");
      await expect(session.discard()).rejects.toThrow("502");
      await session.discard();
    }
  );
  expect(sent).toEqual(["GET", "GET", "DELETE", "GET", "GET", "DELETE"]);
});

test("verify uncertain deletion without ever deleting a replacement", async () => {
  const sent = await requests(
    [
      unavailable(),
      bundle(),
      unavailable(),
      bundle({ ...draft.raw, meta: { versionId: "4" } }),
    ],
    async () => {
      await discardDraft(draft);
      await expect(discardDraft(draft)).rejects.toThrow("502");
    }
  );
  expect(sent).toEqual(["DELETE", "GET", "DELETE", "GET"]);
});

test("a replacement draft updates the discarded title but preserves new typing", async () => {
  for (const typed of [false, true]) {
    const session = new CoSession("p", { id: "sam", name: "Sam" });
    session.ydoc = new Doc();
    session.text = session.ydoc.getText("markdown");
    session.meta = session.ydoc.getMap("meta");
    session.base = { ref: "Composition/p-draft/_history/3", title: draft.title, text: "" };
    session.setTitle(typed ? "Local edit" : draft.title);
    const replacement = { ...draft.raw, meta: { versionId: "5" }, title: "Replacement" };
    await requests(
      [bundle(replacement), Response.json(page.raw), Response.json({})],
      () => session.refresh()
    );
    expect(session.title).toBe(typed ? "Local edit" : replacement.title);
    expect(session.base.ref).toBe("Composition/p-draft/_history/5");
    session.ydoc.destroy();
  }
});

test("an ambiguous publish requires an exact provenance link in both directions", async () => {
  for (const [version, source] of [
    ["2", "3"],
    ["2", "4"],
    ["1", "3"],
  ]) {
    const proof = {
      target: [{ reference: "Composition/p/_history/" + version }],
      entity: [
        {
          role: "source",
          what: { reference: "Composition/p-draft/_history/" + source },
        },
      ],
    };
    const sent = await requests(
      [
        unavailable(),
        Response.json({ ...page.raw, meta: { versionId: "2" } }),
        bundle(proof),
      ],
      async () => {
        const reply = publishDraft(page, draft);
        if (version === "2" && source === "3")
          expect((await reply).versionId).toBe("2");
        else await expect(reply).rejects.toThrow("502");
      }
    );
    expect(sent).toEqual(["POST", "GET", "GET"]);
  }
});

test("permission denial is final, with no follow-up reads or retry", async () => {
  const sent = await requests(
    [new Response("", { status: 403 }), new Response("", { status: 403 })],
    async () => {
      await expect(publishDraft(page, draft)).rejects.toThrow("403");
      await expect(discardDraft(draft)).rejects.toThrow("403");
    }
  );
  expect(sent).toEqual(["POST", "DELETE"]);
});
