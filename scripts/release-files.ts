import { MAX_IMAGE_BYTES } from "../src/binary/model";
import { downloadPolicy, extension, planDownloads } from "./attachment-policy";

import { Database } from "bun:sqlite";
import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  lstatSync,
  existsSync,
} from "node:fs";
import { resolve } from "node:path";

import { convertStorage } from "../src/port/confluence";
import { digest, imageIdentity, pageImage } from "../src/port/pageImage";
import budget from "./demo-file-budget.json";

// The private archive, review queue and public Binary manifests are different
// sets. Only charge this budget for bytes selected for the public seed.
export function selectDemoFiles<
  T extends { page: string; sha256: string; size: number }
>(
  candidates: T[],
  reviewed: Set<string>,
  limits: { bytes: number; count: number }
) {
  if (
    ![limits.bytes, limits.count].every(
      (n) => Number.isSafeInteger(n) && n >= 0
    )
  )
    throw Error("Invalid demo file budget");
  const order = new Map([...reviewed].map((hash, i) => [hash, i]));
  const groups = new Map<string, T[]>();
  for (const item of candidates) {
    if (!reviewed.has(item.sha256)) continue;
    if (!groups.has(item.page)) groups.set(item.page, []);
    groups.get(item.page)!.push(item);
  }
  const priority = (items: T[]) =>
    items.reduce((rank, x) => Math.min(rank, order.get(x.sha256)!), Infinity);
  const selected: T[] = [];
  let bytes = 0;
  for (const group of [...groups.values()].sort(
    (a, b) => priority(a) - priority(b) || a[0].page.localeCompare(b[0].page)
  )) {
    const size = group.reduce((total, item) => total + item.size, 0);
    if (
      selected.length + group.length > limits.count ||
      bytes + size > limits.bytes
    )
      continue;
    bytes += size;
    selected.push(...group);
  }
  return { selected, bytes };
}

export function stageFiles(
  snapshot: string,
  pages: { id: number; space_key: string }[],
  out: string,
  archive?: string,
  finalDirectory = out,
  source = snapshot
) {
  const db = new Database(snapshot, { readonly: true });
  const store = archive && new Database(source, { readonly: true });
  const blobs = store && store.query("select * from attachment_blobs where sha256=?");
  const transfers = archive && db.query(
    "select sha256 from file_transfers where key=? and status=200 order by id desc limit 1"
  );
  const approval = archive && resolve(archive, "approved-sha256.json");
  const reviewed = new Set<string>(
    approval && existsSync(approval)
      ? JSON.parse(readFileSync(approval, "utf8"))
      : []
  );
  const stage = (key: string, size: number) => {
    if (!blobs || !transfers) return;
    const transfer = transfers.get(key) as {sha256: string} | null;
    if (!transfer || (process.env.STOKE_SEED_BLOBS && !reviewed.has(transfer.sha256))) return;
    const row = blobs.get(transfer.sha256) as any;
    if (!row) throw Error("Missing archived attachment");
    const bytes =
      row.codec === "zstd" ? Bun.zstdDecompressSync(row.data) : row.data;
    if (bytes.length !== size || digest(bytes) !== row.sha256)
      throw Error("Invalid archived attachment");
    const file = resolve(out, "files", key);
    writeFileSync(file, bytes, { flag: "wx", mode: 0o600 });
    return file;
  };
  if (blobs) mkdirSync(resolve(out, "files"), { mode: 0o700 });
  const body = db.query("select body_storage from pages where id=?");
  const attachments = db.query(
    "select id,title,media_type,file_size,version_number from attachments where page_id=? and space_key=?"
  );
  const policy = downloadPolicy();
  const titles = new Map<string, string | null>();
  const ids = new Set(pages.map((p) => String(p.id)));
  for (const row of db
    .query("select id,title,space_key from pages where is_deleted=0")
    .all() as any[]) {
    if (!ids.has(String(row.id))) continue;
    const key = row.space_key + "|" + row.title;
    titles.set(key, titles.has(key) ? null : String(row.id));
  }
  const references = new Map<string, Set<string>>();
  let unmatched = 0;
  if (policy.inlineImages === "all")
    for (const p of pages) {
      const text = (body.get(p.id) as any).body_storage || "";
      if (!/ri:attachment|drawio/i.test(text)) continue;
      convertStorage(text, {
        attachment(ref) {
          if (!ref.inlineImage) return;
          const owner = ref.page
            ? titles.get(
                (ref.page.spaceKey ?? p.space_key) + "|" + ref.page.title
              )
            : String(p.id);
          if (!owner) {
            unmatched++;
            return;
          }
          if (!references.has(owner)) references.set(owner, new Set());
          references.get(owner)!.add(ref.filename);
          return undefined;
        },
      });
    }
  const inventory = [];
  const inline = new Set<string>();
  const documents: any[] = [],
    wanted: any[] = [],
    pending: any[] = [];
  let total = 0,
    owners = 0,
    invalid = 0,
    unsupported = 0;
  for (const p of pages) {
    const page = String(p.id),
      available = attachments.all(p.id, p.space_key) as any[];
    const byName = new Map();
    for (const a of available) {
      if (
        !Number.isSafeInteger(a.version_number) ||
        a.version_number < 1 ||
        !Number.isSafeInteger(a.file_size) ||
        a.file_size < 1
      )
        continue;
      const file = {
        page,
        space: p.space_key,
        ext: extension(a.title),
        name: a.title,
        id: String(a.id),
        version: a.version_number,
        type: a.media_type,
        size: a.file_size,
        key: "cf-att-" + a.id + "-v" + a.version_number,
      };
      inventory.push(file);
      byName.set(a.title, file);
    }
    const names = references.get(page) ?? [];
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
      const source = byName.get(name);
      if (!source) {
        unmatched++;
        continue;
      }
      const { space, ext, name: filename, ...target } = source;
      if (target.size > policy.maxFileBytes) continue;
      const renderable = imageIdentity(page, a);
      count++;
      total += target.size;
      wanted.push(target);
      inline.add(target.key);
      // Preserve original bytes even when Stoke cannot safely render them.
      if (!renderable) {
        unsupported++;
        continue;
      }
      const file = stage(target.key, target.size);
      if (!file) continue;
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
      pending.push({
        ...entry,
        file: resolve(finalDirectory, "files", target.key),
        sha256: digest(image.bytes),
      });
    }
    if (count) owners++;
  }
  const { ordered, coverage } = planDownloads(inventory, inline, policy);
  const sample = ordered.map(({ space, ext, name, ...target }) => {
    if (target.size > MAX_IMAGE_BYTES) {
      unsupported++;
      return target;
    }
    if (blobs) {
      const file = stage(target.key, target.size);
      if (file) {
        const stat = lstatSync(file);
        if (!stat.isFile() || stat.size !== target.size) invalid++;
        else
          documents.push({
            ...target,
            file: resolve(finalDirectory, "files", target.key),
            name,
            sha256: digest(readFileSync(file)),
          });
      }
    }
    return target;
  });
  if (store) store.close();
  db.close();
  const {selected:images,bytes:imageBytes}=selectDemoFiles(pending,reviewed,budget.images);
  const {selected:files,bytes:fileBytes}=selectDemoFiles(documents,reviewed,budget.downloads);
  for (const [file, data] of [
    ["attachment-policy", policy],
    ["attachment-types", coverage],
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
    selectedPayloadBytes:imageBytes+fileBytes,
    approvedImages: images.length,
    approvedDownloads: files.length,
    owners,
    images: wanted.length,
    sample: sample.length,
    documents: documents.length,
    bytes: total,
    unmatched,
    unsupported,
    priority: sample.filter((x) => x.priority).length,
    downloadBytes: sample.reduce((sum, x) => sum + x.size, 0),
    pending: pending.length,
    invalid,
  };
}
