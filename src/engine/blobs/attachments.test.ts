import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import {
  attachmentDigestUrl,
  collectAttachmentHashes,
  dehydrateDocumentReference,
  hydrateDocumentReference,
  type StoredAttachmentBlob,
} from "./attachments";

describe("DocumentReference attachment_blob deduplication", () => {
  test("round-trips compressible markdown bit-for-bit and deduplicates identical content", () => {
    const markdown = "# Meeting Minutes\n\n".repeat(200) + "Action item: review PR #42.\n";
    const data = Buffer.from(markdown, "utf8").toString("base64");
    const doc = {
      resourceType: "DocumentReference",
      id: "cf-rev-1",
      status: "superseded",
      content: [
        {
          attachment: {
            contentType: "text/markdown",
            size: Buffer.byteLength(markdown),
            data,
          },
        },
      ],
    };

    const { resource: slim, blobs, changed } = dehydrateDocumentReference(doc);
    expect(changed).toBe(true);
    expect(blobs).toHaveLength(1);
    expect(blobs[0].encoding).toBe(1); // deflate compressed
    expect(blobs[0].payload.length).toBeLessThan(blobs[0].rawSize / 4);
    expect(slim.content[0].attachment.data).toBeUndefined();
    expect(slim.content[0].attachment._data.extension).toEqual([
      { url: attachmentDigestUrl, valueString: blobs[0].hex },
    ]);

    const hashes = new Set<string>();
    collectAttachmentHashes(slim, hashes);
    expect([...hashes]).toEqual([blobs[0].hex]);

    const store = new Map<string, StoredAttachmentBlob>([
      [blobs[0].hex, { encoding: blobs[0].encoding, payload: blobs[0].payload }],
    ]);
    const restored = hydrateDocumentReference(slim, store);
    expect(restored).toEqual(doc);
  });

  test("preserves existing _data extensions and handles incompressible random bytes", () => {
    const raw = randomBytes(1024);
    const data = raw.toString("base64");
    const doc = {
      resourceType: "DocumentReference",
      id: "bin-att",
      status: "current",
      content: [
        {
          attachment: {
            contentType: "application/octet-stream",
            data,
            _data: {
              id: "att-1",
              extension: [{ url: "http://example.org/ext", valueString: "keep-me" }],
            },
          },
        },
      ],
    };

    const { resource: slim, blobs, changed } = dehydrateDocumentReference(doc);
    expect(changed).toBe(true);
    expect(blobs).toHaveLength(1);
    expect(blobs[0].encoding).toBe(0); // raw fallback for incompressible bytes
    expect(slim.content[0].attachment._data.id).toBe("att-1");
    expect(slim.content[0].attachment._data.extension).toHaveLength(2);

    const store = new Map<string, StoredAttachmentBlob>([
      [blobs[0].hex, { encoding: blobs[0].encoding, payload: blobs[0].payload }],
    ]);
    const restored = hydrateDocumentReference(slim, store);
    expect(restored).toEqual(doc);
  });

  test("leaves tiny (<256 chars) and non-canonical base64 inline verbatim", () => {
    const tiny = Buffer.from("hello").toString("base64");
    const nonCanonical = Buffer.from("a".repeat(300)).toString("base64").replace(/.{64}/g, "$&\n");
    const doc = {
      resourceType: "DocumentReference",
      id: "edge",
      status: "current",
      content: [
        { attachment: { contentType: "text/plain", data: tiny } },
        { attachment: { contentType: "text/plain", data: nonCanonical } },
      ],
    };

    const { resource: slim, blobs, changed } = dehydrateDocumentReference(doc);
    expect(changed).toBe(false);
    expect(blobs).toHaveLength(0);
    expect(slim).toEqual(doc);
  });

  test("R3-LOW-1: rejects caller-supplied engine-attachment-sha256 extension even when data is omitted", () => {
    const forged = {
      resourceType: "DocumentReference",
      id: "forged-pointer",
      status: "current",
      content: [
        {
          attachment: {
            contentType: "text/plain",
            _data: {
              extension: [{ url: attachmentDigestUrl, valueString: "a".repeat(64) }],
            },
          },
        },
      ],
    };
    expect(() => dehydrateDocumentReference(forged)).toThrow("Reserved DocumentReference attachment extension");
  });
});
