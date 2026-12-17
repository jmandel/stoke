// Historical versions are immutable source documents, never additional live
// Compositions. The caller supplies exactly the current porter's eligible pages.
import { Database } from "bun:sqlite";
import { convertStorage } from "../src/port/confluence";
import type { ConvertContext } from "../src/port/confluence";
import { importIdentity } from "../src/port/importIdentity";
import { publicText } from "./public-text";
import { approvedSpace, withheldPages } from "./public-spaces";

const identity = importIdentity(true);
type AuthorId = (userKey: string) => string | undefined;
export function revisionDocument(page: any, source: any, ctx: ConvertContext, authorId?: AuthorId) {
  const id = String(page.id),
    n = source.version?.number;
  if (
    !/^[1-9]\d+$/.test(id) ||
    String(source.id) !== id ||
    !approvedSpace(page.space.key) ||
    source.space !== page.space.key ||
    !Number.isSafeInteger(n) ||
    n < 1 ||
    !Number.isSafeInteger(page.version.number) ||
    n > page.version.number ||
    typeof source.body?.value !== "string" ||
    !source.version.when ||
    withheldPages.has(id) ||
    page.ancestors?.some((a: any) => withheldPages.has(String(a.id)))
  ) {
    throw Error("Invalid Confluence revision");
  }
  const editor = source.version.by?.displayName;
  const key = source.version.by?.userKey;
  const actor = typeof key === "string" && key.trim() ? authorId?.(key) : undefined;
  const title = publicText(source.title || "Untitled");
  // Current votes and the current attachment directory aren't historical evidence.
  const converted = convertStorage(publicText(source.body.value), {
    ...ctx,
    title,
    vote: undefined,
    attachments: undefined,
  });
  const props = converted.properties.map(
    ({ key, value }) => "- " + key + ": " + value
  );
  const text =
    publicText(
      [
        converted.markdown.trim(),
        ...(props.length ? ["## Properties", props.join("\n")] : []),
      ].join("\n\n")
    ) + "\n";
  const bytes = Buffer.from(text);
  return {
    resourceType: "DocumentReference",
    id: "cf-rev-" + id + "-" + n,
    status: "superseded",
    type: {
      coding: [
        {
          system: "https://stoke.exe.xyz/fhir/CodeSystem/document-kind",
          code: "confluence-version",
        },
      ],
    },
    identifier: [
      {
        system: "https://confluence.hl7.org/content/version",
        value: id + "/" + n,
      },
    ],
    date: new Date(source.version.when).toISOString(),
    description: title,
    ...(editor || actor ? { author: [{
      ...(editor ? { display: publicText(identity.label(editor)) } : {}),
      ...(actor ? { reference: "Practitioner/" + actor } : {}),
    }] } : {}),
    context: { related: [{ reference: "Composition/cf-" + id }] },
    content: [
      {
        attachment: {
          contentType: "text/markdown",
          size: bytes.length,
          data: bytes.toString("base64"),
        },
      },
    ],
  };
}

export function* revisionDocuments(
  path: string,
  pages: any[],
  context: (page: any) => ConvertContext,
  authorId?: AuthorId
) {
  const db = new Database(path, { readonly: true });
  try {
    // Capture a consistent set of keys without keeping a read lock through the import.
    const inventory = db
      .query("SELECT page,version FROM revisions WHERE status=200")
      .all() as { page: number; version: number }[];
    const byPage = new Map<number, number[]>();
    for (const { page, version } of inventory) {
      if (!byPage.has(page)) byPage.set(page, []);
      byPage.get(page)!.push(version);
    }
    const get = db.query(
      "SELECT data FROM revisions WHERE page=? AND version=? AND status=200"
    );
    for (const p of pages) {
      const versions = byPage.get(Number(p.id));
      if (!versions) continue;
      const ctx = context(p);
      for (const v of versions) {
        if (v >= p.version.number) continue;
        const row = get.get(Number(p.id), v) as { data: Uint8Array };
        const r = JSON.parse(
          new TextDecoder().decode(Bun.zstdDecompressSync(row.data))
        );
        if (r.version?.number !== v) throw Error("Wrong Confluence revision");
        yield revisionDocument(p, r, ctx, authorId);
      }
      yield revisionDocument(
        p,
        {
          id: p.id,
          title: p.title,
          space: p.space.key,
          version: p.version,
          body: p.body.storage,
        },
        ctx,
        authorId
      );
    }
  } finally {
    db.close();
  }
}
