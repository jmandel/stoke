import { SQL } from "bun";
import { afterEach, describe, expect, test } from "bun:test";
import { verifyIndex } from "../archive";
import { attachmentDigestUrl } from "../blobs/attachments";
import { transaction } from "../commit";
import { Engine, initialize, scopedRead, seed } from "../store";
import { applySlimming, inspectSlimming } from "./slim";

const url = process.env.ENGINE_TEST_DB;
const active: SQL[] = [];

async function fresh() {
  const name = "slim_db_" + crypto.randomUUID().replaceAll("-", "");
  const admin = new SQL(url!);
  try {
    await admin.unsafe("create database " + name);
  } finally {
    await admin.close();
  }
  const dsn = new URL(url!);
  dsn.pathname = "/" + name;
  const db = new SQL(dsn.href);
  active.push(db);
  await initialize(db);
  return db;
}

afterEach(async () => {
  await Promise.all(active.splice(0).map((db) => db.close()));
});

describe("Lossless DB Slimming (slim.ts)", () => {
  test.skipIf(!url)("migrates legacy pre-slim DB idempotently with 100% lossless FHIR reads, history, search, and verifyIndex", async () => {
    const db = await fresh();
    const writer = { actor: "tester", scope: "public" };
    const reader = { actor: "anonymous", epoch: "1", scopes: ["public"] };
    const markdownV1 = "# HL7 Working Group Minutes\n\n" + "Detailed discussion notes about FHIR R4 search parameters.\n".repeat(120);
    const dataB64 = Buffer.from(markdownV1, "utf8").toString("base64");

    await seed(db, [
      {
        scope: "public",
        resource: {
          resourceType: "Practitioner",
          id: "alice",
          name: [{ family: "Alice" }],
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "Group",
          id: "wg-fhir",
          type: "person",
          actual: true,
          name: "FHIR Infrastructure",
          characteristic: [{ code: { coding: [{ system: "urn:test", code: "active" }] }, valueBoolean: true, exclude: false }],
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "Task",
          id: "t-1",
          status: "requested",
          intent: "order",
          description: "Track DB slimming",
          lastModified: "2026-04-01T10:00:00Z",
          meta: { lastUpdated: "2026-04-01T10:00:00.123Z" },
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "Provenance",
          id: "p-1",
          recorded: "2026-04-01T10:00:00.123Z",
          target: [{ reference: "Task/t-1/_history/1" }],
          agent: [
            {
              type: { coding: [{ system: "http://terminology.hl7.org/CodeSystem/provenance-participant-type", code: "author", display: "Author" }] },
              who: { reference: "Practitioner/alice" },
            },
          ],
          meta: { lastUpdated: "2026-04-01T10:00:00.123Z" },
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "DocumentReference",
          id: "doc-hist-1",
          status: "superseded",
          description: "Confluence revision snapshot",
          author: [{ display: "Alice" }],
          content: [
            {
              attachment: {
                contentType: "text/markdown",
                size: Buffer.byteLength(markdownV1),
                data: dataB64,
              },
            },
          ],
          meta: { lastUpdated: "2026-04-01T08:00:00.000Z" },
        },
      },
    ]);

    // Update DocumentReference v2 with identical attachment payload (only author reference added, matching Woodear)
    await transaction(db, writer, {
      resourceType: "Bundle",
      type: "transaction",
      entry: [
        {
          request: { method: "PUT", url: "DocumentReference/doc-hist-1" },
          resource: {
            resourceType: "DocumentReference",
            id: "doc-hist-1",
            status: "superseded",
            description: "Confluence revision snapshot",
            author: [{ display: "Alice", reference: "Practitioner/alice" }],
            content: [
              {
                attachment: {
                  contentType: "text/markdown",
                  size: Buffer.byteLength(markdownV1),
                  data: dataB64,
                },
              },
            ],
          },
        },
      ],
    });

    // Simulate a legacy pre-slim Woodear PG16 layout (old indexes, old folded_digest,
    // _id/_lastUpdated in indexed_term, inline DocRef bodies, old current_reference_pkey, default toast_tuple_target)
    const engine = new Engine(db, "http://localhost/fhir");
    const docV1Before = await engine.read(reader, "DocumentReference/doc-hist-1/_history/1");
    const docV2Before = await engine.read(reader, "DocumentReference/doc-hist-1/_history/2");

    await db.begin(async (tx) => {
      await tx`set local row_security=off`;
      await tx`update public.revision set body = ${JSON.stringify(docV1Before)} where key = 'DocumentReference/doc-hist-1' and version = 1`;
      await tx`update public.revision set body = ${JSON.stringify(docV2Before)} where key = 'DocumentReference/doc-hist-1' and version = 2`;
      await tx`drop function if exists public.fetch_attachment_blobs(text[])`;
      await tx`drop table if exists public.attachment_blob`;
      await tx`alter table public.revision reset (toast_tuple_target)`;

      await tx`drop index if exists public.current_reference_target`;
      await tx`alter table public.current_reference add constraint current_reference_pkey primary key (target, source_key)`;

      await tx`drop view if exists public.term`;
      await tx`drop index if exists public.exact_term`;
      await tx`alter table public.indexed_term drop constraint if exists indexed_term_pkey`;
      await tx`alter table public.indexed_term drop column folded_digest, add column folded_digest uuid generated always as (md5(lower(value))::uuid) stored`;
      await tx`create view public.term with (security_invoker=true) as select key,ordinal,code,value,system,folded_digest,scope,occurrence,words,date_low,date_high from public.indexed_term where slot=(select active from public.index_state) with local check option`;
      await tx`grant select on public.term to engine_reader`;

      // Shift ordinals by +2 and inject legacy _id & _lastUpdated terms for all keys
      await tx`update public.indexed_term set ordinal = ordinal + 2`;
      const [st] = await tx`select active from public.index_state`;
      await tx`
        insert into public.indexed_term (slot, key, scope, ordinal, code, value)
        select ${st.active}::uuid, r.key, r.scope, 0, '_id', split_part(r.key, '/', 2)
        from public.resource r where not r.deleted
        union all
        select ${st.active}::uuid, r.key, r.scope, 1, '_lastUpdated', v.body::jsonb->'meta'->>'lastUpdated'
        from public.resource r join public.revision v on v.key = r.key and v.version = r.current_version
        where not r.deleted
      `;
      await tx`alter table public.indexed_term add primary key (slot, key, ordinal)`;
      await tx`create index owner_terms on public.indexed_term (slot, key, code)`;
      await tx`create index exact_term on public.indexed_term (slot, code, folded_digest, key)`;
    });

    // 1. Inspect detects every slimming opportunity
    const before = await inspectSlimming(db);
    expect(before.needsWork).toBe(true);
    expect(before.hasOwnerTermsIndex).toBe(true);
    expect(before.needsSlimIndexedTermPkey).toBe(true);
    expect(before.needsConditionalFoldedDigest).toBe(true);
    expect(before.needsSlimExactTerm).toBe(true);
    expect(before.redundantIdLastUpdatedRows).toBe(10); // 5 resources * 2
    expect(before.needsCurrentReferenceSlim).toBe(true);
    expect(before.needsAttachmentBlobTable).toBe(true);
    expect(before.inlineDocRefRevisions).toBe(2);
    expect(before.needsRevisionToastTarget).toBe(true);

    // 2. Apply slimming
    const applied = await applySlimming(db, { compact: true });
    expect(applied.changed).toBe(true);
    expect(applied.docRefRevisionsDehydrated).toBe(2);
    expect(applied.redundantTermsDeleted).toBe(10);
    expect(applied.after.needsWork).toBe(false);
    expect(applied.after.hasOwnerTermsIndex).toBe(false);
    expect(applied.after.redundantIdLastUpdatedRows).toBe(0);
    expect(applied.after.inlineDocRefRevisions).toBe(0);

    // 3. Idempotent second run is a no-op
    const second = await applySlimming(db, { compact: true });
    expect(second.changed).toBe(false);
    expect(second.docRefRevisionsDehydrated).toBe(0);
    expect(second.redundantTermsDeleted).toBe(0);

    // 4. Verify ONLY 1 unique attachment_blob stored for BOTH DocumentReference revisions!
    const [blobCnt] = await db`select count(*)::int as n from public.attachment_blob`;
    expect(blobCnt.n).toBe(1);
    const rawBodies = await db`select version, body from public.revision where key = 'DocumentReference/doc-hist-1' order by version`;
    expect(rawBodies).toHaveLength(2);
    for (const r of rawBodies as Array<{ version: number; body: string }>) {
      expect(r.body).toContain(attachmentDigestUrl);
      expect(r.body).not.toContain(dataB64.slice(0, 64));
    }

    // 5. Verify 100% bit-for-bit lossless DocumentReference reads across read, vread, _history, search, and _elements!
    const docV1After = await engine.read(reader, "DocumentReference/doc-hist-1/_history/1");
    const docV2After = await engine.read(reader, "DocumentReference/doc-hist-1/_history/2");
    const docCurAfter = await engine.read(reader, "DocumentReference/doc-hist-1");
    expect(docV1After).toEqual(docV1Before);
    expect(docV2After).toEqual(docV2Before);
    expect(docCurAfter).toEqual(docV2Before);

    const histBundle = await engine.history(reader, "DocumentReference/doc-hist-1/_history");
    expect(histBundle.total).toBe(2);
    expect(histBundle.entry[0].resource).toEqual(docV2Before);
    expect(histBundle.entry[1].resource).toEqual(docV1Before);

    const docSearch = await engine.search(reader, "DocumentReference?author=Practitioner/alice");
    expect(docSearch.total).toBe(1);
    expect(docSearch.entry[0].resource).toEqual(docV2Before);

    // R4 _elements retains mandatory DocumentReference.content (hydrated!) while omitting optional description/author
    const docElements = await engine.read(reader, "DocumentReference/doc-hist-1?_elements=id,status");
    expect(docElements.status).toBe("superseded");
    expect(docElements.description).toBeUndefined();
    expect(docElements.author).toBeUndefined();
    expect(docElements.content[0].attachment.data).toBe(dataB64);

    // 6. Verify verifyIndex() passes 100% (ordinals + values match fresh extraction!)
    const verified = await verifyIndex(db);
    expect(verified.heads).toBe(5);

    // 7. Verify all _id, _lastUpdated, Provenance, and _filter queries remain 100% lossless!
    expect((await engine.search(reader, "?_id=t-1")).total).toBe(1);
    expect((await engine.search(reader, "?_type=Task,Provenance&_id=p-1")).total).toBe(1);
    expect((await engine.search(reader, "Task?_id=t-1")).total).toBe(1);
    expect((await engine.search(reader, 'Task?_filter=_id eq "T-1"')).total).toBe(1);
    expect((await engine.search(reader, "Task?_lastUpdated=ge2026-04-01T00:00:00Z")).total).toBe(1);
    expect((await engine.search(reader, "Provenance?target=Task/t-1&agent=Practitioner/alice&agent-type=author&agent-type:text=Author")).total).toBe(1);
    expect((await engine.search(reader, "Provenance?_sort=-_lastUpdated")).total).toBe(1);
    expect((await engine.search(reader, "Task?_sort=-_lastUpdated")).total).toBe(1);

    // 8. Verify delete referential integrity still blocks deleting referenced Practitioner/alice (409)
    await expect(
      transaction(db, writer, {
        resourceType: "Bundle",
        type: "transaction",
        entry: [{ request: { method: "DELETE", url: "Practitioner/alice" } }],
      })
    ).rejects.toThrow("Resource is still referenced");

    // 9. Verify engine_reader cannot directly scan attachment_blob (only hydrate via SECURITY DEFINER helper)
    await expect(
      scopedRead(db, reader, (tx) => tx`select * from public.attachment_blob`)
    ).rejects.toThrow();
  });
});
