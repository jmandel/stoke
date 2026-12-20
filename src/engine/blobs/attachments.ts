import type { SQL, TransactionSQL } from "bun";
import { createHash } from "node:crypto";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { NS } from "../../model";
import { SearchError } from "../query";

// Internal primitive extension placed on DocumentReference.content[].attachment._data
// when the canonical base64 attachment bytes are deduplicated into public.attachment_blob.
export const attachmentDigestUrl = NS + "/StructureDefinition/engine-attachment-sha256";
export const ATTACHMENT_INLINE_THRESHOLD = 256;

export type AttachmentBlob = {
  sha256: Uint8Array;
  hex: string;
  encoding: 0 | 1; // 0 = raw decoded bytes, 1 = raw deflate compressed
  rawSize: number;
  payload: Uint8Array;
};

export type StoredAttachmentBlob = {
  encoding: number;
  payload: Uint8Array;
};

export function hasAttachmentPointer(body: string | null | undefined): boolean {
  return typeof body === "string" && body.includes(attachmentDigestUrl);
}

/**
 * Losslessly extract canonical base64 `content[].attachment.data` payloads (>= 256 chars)
 * from a DocumentReference into content-addressed, deflate-compressed blobs.
 *
 * Bit-for-bit losslessness guarantee: only canonical base64 strings where
 * `Buffer.from(raw).toString("base64") === data` are dehydrated; non-canonical
 * strings stay inline verbatim.
 */
export function dehydrateDocumentReference(resource: any): {
  resource: any;
  blobs: AttachmentBlob[];
  changed: boolean;
} {
  if (resource?.resourceType !== "DocumentReference" || !Array.isArray(resource.content)) {
    return { resource, blobs: [], changed: false };
  }
  for (const item of resource.content) {
    const ext = item?.attachment?._data?.extension;
    if (Array.isArray(ext) && ext.some((e: any) => e?.url === attachmentDigestUrl)) {
      throw new SearchError("Reserved DocumentReference attachment extension", 400);
    }
  }
  const blobs: AttachmentBlob[] = [];
  let changed = false;
  let content: any[] | undefined;

  for (let i = 0; i < resource.content.length; i++) {
    const item = resource.content[i];
    const att = item?.attachment;
    const data = att?.data;
    if (typeof data !== "string" || data.length < ATTACHMENT_INLINE_THRESHOLD) continue;
    const raw = Buffer.from(data, "base64");
    if (raw.toString("base64") !== data) continue;

    const sha256 = createHash("sha256").update(raw).digest();
    const hex = sha256.toString("hex");
    const deflated = deflateRawSync(raw, { level: 6 });
    const compressed = deflated.length < raw.length;
    blobs.push({
      sha256,
      hex,
      encoding: compressed ? 1 : 0,
      rawSize: raw.length,
      payload: compressed ? deflated : raw,
    });

    const nextContent = content ?? (content = resource.content.slice());
    const nextAtt = { ...att };
    delete nextAtt.data;
    const existingExt = Array.isArray(att._data?.extension)
      ? att._data.extension.filter((e: any) => e?.url !== attachmentDigestUrl)
      : [];
    nextAtt._data = {
      ...(att._data ?? {}),
      extension: [...existingExt, { url: attachmentDigestUrl, valueString: hex }],
    };
    nextContent[i] = { ...item, attachment: nextAtt };
    changed = true;
  }

  if (!changed) return { resource, blobs, changed: false };
  return { resource: { ...resource, content }, blobs, changed: true };
}

export function collectAttachmentHashes(resource: any, out: Set<string>): void {
  if (resource?.resourceType !== "DocumentReference" || !Array.isArray(resource.content)) return;
  for (const item of resource.content) {
    const ext = item?.attachment?._data?.extension;
    if (!Array.isArray(ext)) continue;
    for (const e of ext) {
      if (e?.url === attachmentDigestUrl && typeof e.valueString === "string") {
        if (!/^[a-f0-9]{64}$/.test(e.valueString)) {
          throw Error("Invalid stored attachment blob digest");
        }
        out.add(e.valueString);
      }
    }
  }
}

export function decodeAttachmentBlob(blob: StoredAttachmentBlob, expectedHex: string): string {
  const bytes =
    blob.encoding === 1
      ? inflateRawSync(blob.payload)
      : blob.encoding === 0
      ? Buffer.from(blob.payload)
      : (() => {
          throw Error(`Unsupported attachment_blob encoding ${blob.encoding}`);
        })();
  const actualHex = createHash("sha256").update(bytes).digest("hex");
  if (actualHex !== expectedHex) {
    throw Error(`Attachment blob digest mismatch: expected ${expectedHex}, got ${actualHex}`);
  }
  return bytes.toString("base64");
}

export function hydrateDocumentReference(
  resource: any,
  blobsByHex: ReadonlyMap<string, StoredAttachmentBlob>
): any {
  if (resource?.resourceType !== "DocumentReference" || !Array.isArray(resource.content)) {
    return resource;
  }
  let changed = false;
  let content: any[] | undefined;

  for (let i = 0; i < resource.content.length; i++) {
    const item = resource.content[i];
    const att = item?.attachment;
    const ext = att?._data?.extension;
    if (!Array.isArray(ext)) continue;
    const refs = ext.filter((e: any) => e?.url === attachmentDigestUrl);
    if (!refs.length) continue;
    const hex = refs[0].valueString;
    if (
      refs.length !== 1 ||
      typeof hex !== "string" ||
      !/^[a-f0-9]{64}$/.test(hex) ||
      att.data !== undefined
    ) {
      throw Error("Invalid stored DocumentReference attachment pointer");
    }
    const blob = blobsByHex.get(hex);
    if (!blob) throw Error(`Missing attachment_blob ${hex}`);
    const base64 = decodeAttachmentBlob(blob, hex);

    const nextContent = content ?? (content = resource.content.slice());
    const nextAtt: any = { ...att, data: base64 };
    const remainingExt = ext.filter((e: any) => e?.url !== attachmentDigestUrl);
    const nextDataElem = { ...att._data };
    if (remainingExt.length) nextDataElem.extension = remainingExt;
    else delete nextDataElem.extension;
    if (Object.keys(nextDataElem).length) nextAtt._data = nextDataElem;
    else delete nextAtt._data;

    nextContent[i] = { ...item, attachment: nextAtt };
    changed = true;
  }

  return changed ? { ...resource, content } : resource;
}

export async function storeAttachmentBlobs(
  tx: TransactionSQL,
  blobs: readonly AttachmentBlob[]
): Promise<number> {
  if (!blobs.length) return 0;
  const unique = new Map<string, AttachmentBlob>();
  for (const b of blobs) {
    if (!unique.has(b.hex)) unique.set(b.hex, b);
  }
  const list = [...unique.values()];
  // Chunk inserts to keep wire parameter count bounded.
  for (let i = 0; i < list.length; i += 256) {
    const chunk = list.slice(i, i + 256).map((b) => ({
      sha256: b.sha256,
      encoding: b.encoding,
      raw_size: b.rawSize,
      payload: b.payload,
    }));
    await tx`insert into public.attachment_blob ${tx(chunk)} on conflict (sha256) do nothing`;
  }
  return list.length;
}

export async function fetchAttachmentBlobs(
  tx: SQL | TransactionSQL,
  hashes: readonly string[]
): Promise<Map<string, StoredAttachmentBlob>> {
  const map = new Map<string, StoredAttachmentBlob>();
  if (!hashes.length) return map;
  const unique = [...new Set(hashes)];
  for (let i = 0; i < unique.length; i += 512) {
    const chunk = unique.slice(i, i + 512);
    const rows = await tx`select hex, encoding, payload from public.fetch_attachment_blobs(${tx.array(chunk)}::text[])`;
    for (const row of rows as Array<{ hex: string; encoding: number; payload: Uint8Array }>) {
      map.set(row.hex, { encoding: Number(row.encoding), payload: row.payload });
    }
  }
  return map;
}

export async function hydrateDocumentReferences(
  tx: SQL | TransactionSQL,
  resources: any[]
): Promise<any[]> {
  const needed = new Set<string>();
  for (const r of resources) collectAttachmentHashes(r, needed);
  if (!needed.size) return resources;
  const blobs = await fetchAttachmentBlobs(tx, [...needed]);
  return resources.map((r) => hydrateDocumentReference(r, blobs));
}

export const attachmentBlobDDL = `
create table if not exists public.attachment_blob (
  sha256 bytea primary key,
  encoding smallint not null check (encoding in (0, 1)),
  raw_size integer not null check (raw_size >= 0),
  payload bytea not null
);
alter table public.attachment_blob alter column payload set storage external;
revoke all on public.attachment_blob from public, engine_reader;

create or replace function public.fetch_attachment_blobs(hashes text[])
returns table(hex text, encoding smallint, payload bytea)
language sql stable strict security definer
set search_path=pg_catalog,pg_temp
begin atomic
  select encode(b.sha256, 'hex') as hex, b.encoding, b.payload
  from public.attachment_blob b
  where b.sha256 = any(array(select decode(h, 'hex') from unnest(hashes) as h));
end;
revoke all on function public.fetch_attachment_blobs(text[]) from public;
grant execute on function public.fetch_attachment_blobs(text[]) to engine_reader;
`;
