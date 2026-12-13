import { downloadTypes } from "../src/port/pageDownload";
// Offline only. Input is the reviewed inventory produced by history-scope.ts.
import { Database } from "bun:sqlite";
import { readFileSync, mkdirSync, writeFileSync, lstatSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { publicSpaces, withheldPages } from "./public-spaces";
import { convertStorage } from "../src/port/confluence";
import { digest, imageIdentity, pageImage } from "../src/port/pageImage";
const [snapshot, inventory, out, storage, downloads] = Bun.argv.slice(2);
if (!out) throw Error("Expected data.db reviewed-pages.json NEW_PRIVATE_DIR [offline-image-dir]");
const approved = new Set(publicSpaces(snapshot));
const db = new Database(snapshot, { readonly: true });
const pages = await Bun.file(inventory).json();
const lookup = db.query("select id,space_key,version_number,parent_id from pages where is_deleted=0");
const all = new Map((lookup.all() as any[]).map((r) => [String(r.id), r]));
const ids = new Set<string>();
for (const p of pages) {
  const id = String(p.id),
    page = all.get(id);
  if (
    ids.has(id) ||
    !page ||
    !approved.has(page.space_key) ||
    page.space_key !== p.space_key ||
    page.version_number !== p.version_number
  )
    throw Error("Inventory mismatch");
  ids.add(id);
  const seen = new Set();
  for (let node = page; node; node = all.get(String(node.parent_id))) {
    if (withheldPages.has(String(node.id)) || seen.has(node.id)) throw Error("Excluded page tree");
    seen.add(node.id);
  }
}
if (!ids.size) throw Error("Empty inventory");
const body = db.query("select body_storage from pages where id=?");
const attachments = db.query(
  "select id,title,media_type,file_size,version_number from attachments where page_id=? and space_key=?"
);
// Sample eight distinct owners per format in inventory order. Keep these
// separate from the image allowlist, including during review and import.
const sample: any[] = [];
const formats = new Map(downloadTypes.map((type) => [type, new Set<string>()] as const));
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
    if (!owners || owners.size >= 8 || owners.has(page) || !(a.file_size > 0 && a.file_size <= 5 * 1024 ** 2))
      continue;
    if (!Number.isSafeInteger(a.version_number) || a.version_number < 1) continue;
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
      documents.push({ ...target, file, name: a.title, sha256: digest(readFileSync(file)) });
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
mkdirSync(out, { mode: 0o700 });
for (const [file, data] of [
  ["wanted", wanted],
  ["sample", sample],
  ["pending-downloads", documents],
  ["pending-review", pending],
] as const)
  writeFileSync(resolve(out, file + ".json"), JSON.stringify(data, null, 2), {
    mode: 0o600,
    flag: "wx",
  });
console.log({
  pages: ids.size,
  owners,
  images: wanted.length,
  sample: sample.length,
  documents: documents.length,
  bytes: total,
  unmatched,
  pending: pending.length,
  invalid,
});
