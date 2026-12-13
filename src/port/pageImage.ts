import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { sniffImage, MAX_IMAGE_BYTES, isImageType } from "../binary/model";

export function imageIdentity(page: string, a: any) {
  const id = /^(?:att)?([1-9]\d{0,17})$/.exec(String(a?.id))?.[1];
  const version = a?.version?.number,
    size = a?.extensions?.fileSize,
    type = a?.extensions?.mediaType;
  if (
    !/^[1-9]\d{0,17}$/.test(page) ||
    !id ||
    !Number.isSafeInteger(version) ||
    version < 1 ||
    !Number.isSafeInteger(size) ||
    size < 1 ||
    size > MAX_IMAGE_BYTES ||
    !isImageType(type)
  )
    return;
  return {
    page,
    id,
    version,
    size,
    type,
    key: "cf-att-" + id + "-v" + version,
  };
}
export const digest = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");
export function pageImage(page: string, a: any, bin: any, reviewed = false) {
  if (!a || !bin?.file || String(bin.page) !== page || bin.name !== a.title)
    return;
  const target = imageIdentity(page, a);
  if (
    reviewed &&
    (!target ||
      !bin.sha256 ||
      bin.attachment !== target.id ||
      bin.version !== target.version)
  )
    return;
  if (!/^(att)?[1-9]\d{0,17}$/.test(String(a.id)) || !/^\d+$/.test(page))
    return;
  const id = target?.key ?? "cf-att-" + a.id;
  try {
    const file = statSync(bin.file);
    if (
      !file.isFile() ||
      file.size !== bin.size ||
      file.size > MAX_IMAGE_BYTES ||
      (a.extensions?.fileSize != null && file.size !== a.extensions.fileSize)
    )
      return;
    const bytes = readFileSync(bin.file);
    const type = sniffImage(bytes);
    if (
      !type ||
      bytes.length !== file.size ||
      (a.extensions?.mediaType && a.extensions.mediaType !== type) ||
      (bin.sha256 && bin.sha256 !== digest(bytes))
    )
      return;
    return { id, type, size: bytes.length, bytes, page };
  } catch {
    return;
  }
}

export function imageResolver(index: any[], reviewed = false) {
  const byKey = new Map<string, any>();
  for (const bin of index) {
    const key = bin.page + "|" + bin.name;
    byKey.set(key, byKey.has(key) ? null : bin);
  }
  const needed = new Map<
    string,
    { page: string; a: any; bin: any; digest: string }
  >();
  return {
    resolve(page: string, a: any) {
      const bin = byKey.get(page + "|" + a?.title);
      const image = pageImage(page, a, bin, reviewed);
      if (!image) return;
      const existing = needed.get(image.id),
        hash = digest(image.bytes);
      if (existing && (existing.page !== page || existing.digest !== hash))
        throw Error("Conflicting attachment identity");
      needed.set(image.id, { page, a, bin, digest: hash });
      return { url: "/fhir/Binary/" + image.id, image: true, size: image.size };
    },
    *resources(used?: Set<string>) {
      for (const [id, source] of needed) {
        if (used && !used.has(id)) continue;
        const image = pageImage(
          source.page,
          source.a,
          { ...source.bin, sha256: source.digest },
          reviewed
        );
        if (!image || image.id !== id)
          throw Error("Attachment changed during import");
        yield {
          resourceType: "Binary",
          id,
          contentType: image.type,
          securityContext: { reference: "Composition/cf-" + image.page },
          data: image.bytes.toString("base64"),
        };
      }
    },
  };
}
