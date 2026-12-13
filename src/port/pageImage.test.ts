import { test, expect } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { imageResolver, digest } from "./pageImage";
import { convertStorage } from "./confluence";
import { pageComposition, markdownToSections } from "../wiki/model";
test("bind the exact reviewed Confluence image to its FHIR page and recheck bytes at emission", () => {
  const scratch = homedir() + "/hobby/.agent-scratch";
  mkdirSync(scratch, { recursive: true });
  const dir = mkdtempSync(scratch + "/port-img-");
  try {
    const file = dir + "/png";
    const bytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64"
    );
    writeFileSync(file, bytes);
    const a = {
      id: "att56",
      title: "one.png",
      extensions: { mediaType: "image/png", fileSize: bytes.length },
      version: { number: 3 },
    };
    const entry = {
      file,
      size: bytes.length,
      page: "42",
      name: a.title,
      attachment: "56",
      version: 3,
      sha256: digest(bytes),
    };
    const images = imageResolver([entry], true);
    const { markdown } = convertStorage(
      '<ac:image><ri:attachment ri:filename="one.png"/></ac:image>',
      {
        attachment: (r) =>
          r.inlineImage ? images.resolve("42", a) : undefined,
      }
    );
    const c = pageComposition({
      id: "cf-42",
      title: "Example",
      space: "example",
      sections: markdownToSections(markdown),
    });
    expect(JSON.stringify(c)).toContain("/fhir/Binary/cf-att-56-v3");
    expect([...images.resources(new Set())]).toEqual([]);
    expect([...images.resources()]).toEqual([
      {
        resourceType: "Binary",
        id: "cf-att-56-v3",
        securityContext: { reference: "Composition/cf-42" },
        contentType: "image/png",
        data: bytes.toString("base64"),
      },
    ]);
    for (const wrong of [
      { page: "99" },
      { version: 2 },
      { size: 0 },
      { sha256: "" },
      { sha256: "bad" },
      { attachment: "57" },
    ])
      expect(
        imageResolver([{ ...entry, ...wrong }], true).resolve("42", a)
      ).toBeUndefined();
    expect(
      imageResolver([entry, entry], true).resolve("42", a)
    ).toBeUndefined();
    expect(
      images.resolve("42", {
        ...a,
        extensions: { ...a.extensions, mediaType: "image/gif" },
      })
    ).toBeUndefined();
    bytes[20] ^= 1;
    writeFileSync(file, bytes);
    expect(() => [...images.resources()]).toThrow("changed");
    writeFileSync(file, Buffer.alloc(bytes.length));
    expect(imageResolver([entry]).resolve("42", a)).toBeUndefined();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

import { pageDownload } from "./pageDownload";
test("a reviewed file is a versioned inert Binary and page-scoped DocumentReference", () => {
  const dir = mkdtempSync(homedir() + "/hobby/.agent-scratch/port-file-");
  try {
    const file = dir + "/csv";
    const bytes = Buffer.from("Quarter,Present\nQ1,8\n");
    writeFileSync(file, bytes);
    const a = {id:"att123", title:"roll.csv",version:{number:2},
      extensions:{mediaType:"text/csv",fileSize:bytes.length}};
    const entry = {file, size:bytes.length, page:"42", name:a.title, id:"123", version:2,
      type:"text/csv", sha256:digest(bytes)};
    const result = pageDownload("42",a,entry)!;
    expect(result.link.url).toBe("/fhir/Binary/cf-file-123-v2");
    expect(result.binary.contentType).toBe("application/octet-stream");
    expect(result.binary.securityContext.reference).toBe("Composition/cf-42");
    expect(result.document.context.related).toEqual([result.binary.securityContext]);
    expect(result.document.content[0].attachment.contentType).toBe("text/csv");
    for (const patch of [{id:"321"},{page:"45"},{version:1},{name:"x.csv"},{type:"application/pdf"}])
      expect(pageDownload("42",a,{...entry,...patch})).toBeUndefined();
    writeFileSync(file, Buffer.alloc(bytes.length));
    expect(pageDownload("42",a,entry)).toBeUndefined();
  } finally { rmSync(dir,{recursive:true}); }
});
