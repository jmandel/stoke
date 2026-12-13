import { lstatSync, readFileSync } from "node:fs";
import { MAX_IMAGE_BYTES } from "../binary/model";
import { digest } from "./pageImage";

export const downloadTypes = [
  "application/pdf",
  "text/csv",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
];

// Match the exact reviewed attachment version, never a name alone. Download
// bytes are inert. The declared format belongs on the DocumentReference.
export function pageDownload(page: string, a: any, entry: any) {
  const id = String(a?.id ?? "").replace(/^att/, "");
  const version = a?.version?.number;
  const type = a?.extensions?.mediaType;
  const size = a?.extensions?.fileSize;
  if (
    !entry ||
    !/^[1-9]\d{0,17}$/.test(page) ||
    !/^[1-9]\d{0,17}$/.test(id) ||
    !Number.isSafeInteger(version) ||
    version < 1 ||
    !Number.isSafeInteger(size) ||
    size < 1 ||
    size > MAX_IMAGE_BYTES ||
    !downloadTypes.includes(type) ||
    entry.page !== page ||
    entry.id !== id ||
    entry.type !== type ||
    entry.size !== size ||
    entry.version !== version ||
    !entry.name ||
    entry.name !== a.title
  )
    return;
  const stat = lstatSync(entry.file);
  if (!stat.isFile() || stat.size !== size) return;
  const bytes = readFileSync(entry.file);
  if (bytes.length !== size || digest(bytes) !== entry.sha256) return;
  const key = "cf-file-" + id + "-v" + version;
  const owner = { reference: "Composition/cf-" + page };
  const attachment = { title: a.title, contentType: type, size, url: "/fhir/Binary/" + key };
  return {
    binary: {
      resourceType: "Binary",
      id: key,
      contentType: "application/octet-stream",
      securityContext: owner,
      data: bytes.toString("base64"),
    },
    document: {
      resourceType: "DocumentReference",
      id: key,
      status: "current",
      date: a.version.when,
      context: { related: [owner] },
      content: [{ attachment }],
    },
    link: { url: attachment.url, size, image: false },
  };
}
