import { downloadTypes } from "../src/port/pageDownload";

import { Database } from "bun:sqlite";
import { readFileSync, writeFileSync, lstatSync, existsSync } from "node:fs";
import { resolve } from "node:path";

import { convertStorage } from "../src/port/confluence";
import { digest, imageIdentity, pageImage } from "../src/port/pageImage";
export function stageFiles(
  snapshot: string,
  pages: { id: number; space_key: string }[],
  out: string,
  archive?: string
) {
  const db = new Database(snapshot, { readonly: true });
  const storage = archive && resolve(archive, "files/wanted"),
    downloads = archive && resolve(archive, "files/sample");
  const body = db.query("select body_storage from pages where id=?");
  const attachments = db.query(
    "select id,title,media_type,file_size,version_number from attachments where page_id=? and space_key=?"
  );
  // Sample eight distinct owners per format in inventory order. Keep these
  // separate from the image allowlist, including during review and import.
  const sample: any[] = [];
  const formats = new Map(
    downloadTypes.map((type) => [type, new Set<string>()] as const)
  );
  const documents: any[] = [];
  const wanted: any[] = [],
    pending: any[] = [];
  let total = 0,
    owners = 0,
    unmatched = 0,
    invalid = 0;
  for (const p of pages) {
    const page = String(p.id),
      available = attachments.all(p.id, p.space_key) as any[];
    if (!available.length) continue;
    for (const a of available) {
      const owners = formats.get(a.media_type);
      if (
        !owners ||
        owners.size >= 8 ||
        owners.has(page) ||
        !(a.file_size > 0 && a.file_size <= 5 * 1024 ** 2)
      )
        continue;
      if (!Number.isSafeInteger(a.version_number) || a.version_number < 1)
        continue;
      owners.add(page);
      const target = {
        page,
        id: String(a.id),
        version: a.version_number,
        type: a.media_type,
        size: a.file_size,
        key: "cf-att-" + a.id + "-v" + a.version_number,
      };
      sample.push(target);
      if (downloads) {
        const file = resolve(downloads, target.key);
        if (!existsSync(file)) continue;
        const stat = lstatSync(file);
        if (!stat.isFile() || stat.size !== target.size) {
          invalid++;
          continue;
        }
        documents.push({
          ...target,
          file,
          name: a.title,
          sha256: digest(readFileSync(file)),
        });
      }
    }
    const names = new Set<string>();
    convertStorage((body.get(p.id) as any).body_storage || "", {
      attachment(ref) {
        if (ref.inlineImage && !ref.page) names.add(ref.filename);
        return undefined;
      },
    });
    let count = 0;
    for (const name of names) {
      const hits = available.filter((r) => r.title === name);
      if (hits.length !== 1) {
        unmatched++;
        continue;
      }
      const r = hits[0];
      const a = {
        id: r.id,
        title: name,
        version: { number: r.version_number },
        extensions: { mediaType: r.media_type, fileSize: r.file_size },
      };
      const target = imageIdentity(page, a);
      if (!target) {
        unmatched++;
        continue;
      }
      count++;
      total += target.size;
      wanted.push(target);
      if (!storage) continue;
      const file = resolve(storage, target.key);
      if (!existsSync(file)) continue;
      const entry = {
        file,
        page,
        name,
        size: target.size,
        attachment: target.id,
        version: target.version,
      };
      const image = lstatSync(file).isFile() && pageImage(page, a, entry);
      if (!image) {
        invalid++;
        continue;
      }
      pending.push({ ...entry, sha256: digest(image.bytes) });
    }
    if (count) owners++;
  }
  db.close();
  const approval = archive && resolve(archive, "approved-sha256.json");
  const reviewed = new Set<string>(
    approval && existsSync(approval)
      ? JSON.parse(readFileSync(approval, "utf8"))
      : []
  );
  const images = pending.filter((x) => reviewed.has(x.sha256));
  const files = documents.filter((x) => reviewed.has(x.sha256));
  for (const [file, data] of [
    ["images", images],
    ["downloads", files],
    ["wanted", wanted],
    ["sample", sample],
    ["pending-downloads", documents],
    ["pending-review", pending],
  ] as const)
    writeFileSync(resolve(out, file + ".json"), JSON.stringify(data, null, 2), {
      mode: 0o600,
      flag: "wx",
    });
  return {
    approvedImages: images.length,
    approvedDownloads: files.length,
    owners,
    images: wanted.length,
    sample: sample.length,
    documents: documents.length,
    bytes: total,
    unmatched,
    pending: pending.length,
    invalid,
  };
}
