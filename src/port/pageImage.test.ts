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
