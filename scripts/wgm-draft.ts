// Synthetic content only. About 48k characters, close to the upper tail of weeklong minutes.
import { base as target } from "./load-live";
import * as Y from "yjs";
import { seedDoc } from "../src/wiki/coedit";
import { fromText, toText } from "../src/wiki/draft";
import {
  compositionToPage,
  draftComposition,
  draftIdOf,
  markdownToSections,
  pageComposition,
  EXT_PAGE,
  type Page,
} from "../src/wiki/model";

function week() {
  return ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"]
    .map((day, d) =>
      [
        "## " + day,
        ...Array.from({ length: 4 }, (_, q) =>
          [
            "### Quarter " + (q + 1),
            ...Array.from({ length: 10 }, (_, i) => {
              const n = d * 40 + q * 10 + i + 1;
              return (
                "**Load fixture " +
                n +
                "** — Discussion notes for a simulated agenda item. The group reviewed the example, compared the proposed wording with the earlier draft and listed the remaining questions.\n\n- [ ] Check example " +
                n +
                " before the next session."
              );
            }),
          ].join("\n\n"),
        ),
      ].join("\n\n"),
    )
    .join("\n\n");
}

export async function draft(base: string, owner: string, index: number) {
  if (!target || base !== target) throw Error("Expected load generator and isolated test relay");
  const id = "lab-" + crypto.randomUUID(),
    lineage = crypto.randomUUID();
  const ref = "Composition/" + id,
    doc = "Composition/" + draftIdOf(id);
  const title = "LOAD ONLY • WGM minutes • Room " + index;
  async function resource(path: string, body?: unknown, version?: string) {
    const r = await fetch(base + path, {
      method: body ? "PUT" : "GET",
      redirect: "error",
      // Use a fresh connection for writes that cannot safely be replayed.
      ...(body ? { keepalive: false } : {}),
      signal: AbortSignal.timeout(15000),
      headers: {
        "x-stoke-acting-as": owner,
        accept: "application/fhir+json",
        "content-type": "application/fhir+json",
        prefer: "return=representation",
        ...(body && path === doc ? { "x-stoke-doc-lineage": lineage } : {}),
        ...(version ? { "if-match": 'W/"' + version + '"' } : {}),
      },
      body: JSON.stringify(body),
    });
    if (!r.ok) throw Error("WGM fixture " + (body ? "save" : "read") + " HTTP " + r.status);
    const c: any = await r.json();
    if (c.resourceType !== "Composition" || path !== "Composition/" + c.id || !c.meta?.versionId)
      throw Error("WGM resource mismatch");
    if (
      path === doc &&
      (c.status !== "preliminary" ||
        !c.extension?.some((e: any) => e.url === EXT_PAGE.lineage && e.valueString === lineage))
    )
      throw Error("WGM draft lineage mismatch");
    return compositionToPage(c);
  }
  const page = await resource(
    ref,
    pageComposition({ id, title, author: owner, space: "cf-fhiri", sections: markdownToSections(week()) }),
  );
  const text = toText(page);
  if (text.length < 40000) throw Error("Incomplete week fixture");
  const seed = seedDoc(title, text, lineage);
  async function save(markdown: string, prior?: Page) {
    const body = draftComposition(page.raw, fromText(page, title, markdown), prior?.raw);
    return resource(doc, body, prior?.versionId);
  }
  let current = await save(text);
  async function checkpoint(update: Uint8Array, markdown: string) {
    // Only the Markdown projection is durable. Yjs updates travel between connected peers.
    const copy = new Y.Doc();
    try {
      Y.applyUpdate(copy, update);
      if (copy.getText("markdown").toString() !== markdown || copy.getMap("meta").get("title") !== title)
        throw Error("Inconsistent WGM checkpoint");
    } finally {
      copy.destroy();
    }
    current = await save(markdown, current);
  }
  async function verify(markdown: string) {
    const [saved, published] = await Promise.all([resource(doc), resource(ref)]);
    if (
      saved.versionId !== current.versionId ||
      saved.draftOf !== id ||
      saved.title !== title ||
      toText(saved) !== toText(fromText(page, title, markdown))
    )
      throw Error("WGM draft verification failed");
    if (published.versionId !== page.versionId || toText(published) !== text) throw Error("WGM publication changed");
  }
  return { doc, seed, text, title, lineage, baseRef: () => doc + "/_history/" + current.versionId, checkpoint, verify };
}
