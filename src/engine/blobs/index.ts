import { protect, collect } from "./collection";
import type { SQL, TransactionSQL } from "bun";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open, mkdir, link, unlink, lstat } from "node:fs/promises";
import { join } from "node:path";
import { archiveLines } from "../archive/lines";
import { SearchError } from "../query";
import { parseResource, serializeResource, validateResource } from "../wire";
import { binaryReceipt, digestUrl, pointer } from "./pointer";
export { binaryReceipt } from "./pointer";

const digest = (bytes: Buffer) =>
  createHash("sha256").update(bytes).digest("hex");

function decodeBytes(data: unknown) {
  if (typeof data !== "string") throw new SearchError("Invalid base64");
  const original = data.replace(/\s/g, "");
  const bytes = Buffer.from(original, "base64");
  if (bytes.toString("base64") !== original)
    throw new SearchError("Invalid base64");
  return bytes;
}

function checkUpload(r: any) {
  if (r._data?.extension?.some((e: any) => e?.url === digestUrl))
    throw new SearchError("Reserved Binary extension");
}

// Called under upload protection when using external storage. Unreachable files after rollback
// are safe to retain. Never remove a potentially shared object on failure.
export async function prepareBinaries(
  raw: string,
  files?: BinaryFiles
): Promise<string> {
  if (!raw.includes('"Binary"')) return raw;
  const bundle = parseResource(raw);
  if (!Array.isArray(bundle.entry)) return raw;
  for (const entry of bundle.entry) {
    const r = entry?.resource;
    // Contained files always stay inline and use the same validation as standalone uploads.
    if (Array.isArray(r?.contained)) {
      for (const child of r.contained) {
        if (child?.resourceType !== "Binary") continue;
        checkUpload(child);
        if (child.data !== undefined) decodeBytes(child.data);
      }
    }
    if (r?.resourceType !== "Binary") continue;
    checkUpload(r);
    if (files) entry.resource = await files.stage(r);
    else if (r.data !== undefined) decodeBytes(r.data);
  }
  return files ? serializeResource(bundle) : raw;
}

export type NativeBinaryStream = {
  size: number;
  head: Buffer;
  file: ReturnType<typeof Bun.file>;
};

export function collectBinaryPointers(raw: string): string[] {
  if (!raw.includes(digestUrl)) return [];
  const bundle = parseResource(raw);
  if (!Array.isArray(bundle.entry)) return [];
  const hashes = new Set<string>();
  for (const entry of bundle.entry) {
    const r = entry?.resource;
    if (r?.resourceType !== "Binary") continue;
    const hash = pointer(r);
    if (hash) hashes.add(hash);
  }
  return [...hashes];
}

export class BinaryFiles {
  private bound = false;
  constructor(private readonly directory: string) {}

  async bind(db: SQL) {
    if (this.bound) return;
    await db.begin((tx) => this.protect(tx));
    this.bound = true;
  }

  protect(tx: TransactionSQL) {
    return protect(tx, this.directory);
  }

  collect(db: SQL, graceMs: number) {
    return collect(db, this.directory, graceMs);
  }

  async has(hash: string): Promise<boolean> {
    const st = await lstat(join(this.directory, hash)).catch(() => undefined);
    return !!st?.isFile();
  }

  /** Size of a stored file, without reading it. Zero for a Binary that holds its own data. */
  async sizeOf(binary: any): Promise<number> {
    const hash = pointer(binary);
    return hash ? (await lstat(join(this.directory, hash))).size : 0;
  }

  async openNative(binary: any): Promise<NativeBinaryStream | undefined> {
    const hash = pointer(binary);
    if (!hash) return undefined;
    const path = join(this.directory, hash);
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const st = await file.stat();
      if (!st.isFile()) throw Error("Expected Binary file");
      const head = Buffer.alloc(Math.min(64, st.size));
      const { bytesRead } = head.length
        ? await file.read(head, 0, head.length, 0)
        : { bytesRead: 0 };
      return {
        size: st.size,
        head: head.subarray(0, bytesRead),
        file: Bun.file(path),
      };
    } finally {
      await file.close();
    }
  }

  private async read(hash: string) {
    const file = await open(
      join(this.directory, hash),
      constants.O_RDONLY | constants.O_NOFOLLOW
    );
    try {
      if (!(await file.stat()).isFile()) throw Error("Expected Binary file");
      const bytes = await file.readFile();
      if (digest(bytes) !== hash) throw Error("Binary checksum mismatch");
      return bytes;
    } finally {
      await file.close();
    }
  }

  private async put(bytes: Buffer) {
    const hash = digest(bytes);
    const target = join(this.directory, hash);
    // Fast-path: content-addressed blob already exists on disk with matching
    // byte length — skip temp file creation, write, fsync, link, and dir sync.
    const existing = await lstat(target).catch(() => undefined);
    if (existing) {
      if (!existing.isFile() || existing.size !== bytes.length)
        throw Error("Binary checksum mismatch");
      return hash;
    }
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const temporary = join(this.directory, ".stage-" + randomUUID());
    const file = await open(temporary, "wx", 0o600);
    try {
      try {
        await file.writeFile(bytes);
        await file.chmod(0o400);
        await file.sync();
      } finally {
        await file.close();
      }
      // link is atomic and refuses replacement even under concurrent uploads.
      try {
        await link(temporary, target);
      } catch (e: any) {
        if (e.code !== "EEXIST") throw e;
        const raced = await lstat(target).catch(() => undefined);
        if (!raced?.isFile() || raced.size !== bytes.length)
          throw Error("Binary checksum mismatch");
      }
    } finally {
      await unlink(temporary);
    }
    const directory = await open(this.directory, "r");
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
    return hash;
  }

  async stage(binary: any) {
    if (binary?.resourceType !== "Binary")
      throw new SearchError("Expected Binary");
    checkUpload(binary);
    try {
      validateResource(binary);
    } catch {
      throw new SearchError("Invalid Binary");
    }
    if (binary.data === undefined) return binary;
    const bytes = decodeBytes(binary.data);
    return this.stageBytes(binary, bytes);
  }

  // Stage raw bytes directly without base64 encoding (used by trusted bulk
  // loaders such as scripts/import-whova.ts for large slide decks and photos).
  async stageBytes(binary: any, raw: Buffer | Uint8Array) {
    if (binary?.resourceType !== "Binary")
      throw new SearchError("Expected Binary");
    checkUpload(binary);
    const { data: _ignored, ...meta } = binary;
    try {
      validateResource({ ...meta, data: "AA==" });
    } catch {
      throw new SearchError("Invalid Binary");
    }
    const bytes = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    const hash = await this.put(bytes);
    return {
      ...meta,
      _data: {
        ...meta._data,
        extension: [
          ...(meta._data?.extension ?? []),
          { url: digestUrl, valueString: hash },
        ],
      },
    };
  }

  // Read verified raw bytes for a pointer-backed Binary without base64 encoding.
  async readBytes(binary: any): Promise<Buffer | undefined> {
    const hash = pointer(binary);
    if (!hash) return undefined;
    return this.read(hash);
  }

  async hydrate(binary: any) {
    const hash = pointer(binary);
    if (!hash) return binary;
    return {
      ...binaryReceipt(binary),
      data: (await this.read(hash)).toString("base64"),
    };
  }

  // The database archive defines the exact version cut. Walk its immutable
  // revision file, including superseded and deleted Binary versions.
  async copyArchiveObjects(
    directory: string,
    destination: BinaryFiles
  ) {
    const seen = new Set<string>();
    // Stream a digest of first encounters in revision-file order. The
    // content-address itself authenticates the exact bytes read below.
    const inventory = createHash("sha256");
    let bytes = 0;
    for await (const lines of archiveLines(join(directory, "revision.ndjson"))) {
      for (const line of lines) {
        const row = JSON.parse(line);
        if (!row.key.startsWith("Binary/") || !row.body) continue;
        const hash = pointer(parseResource(row.body));
        if (!hash || seen.has(hash)) continue;
        const data = await this.read(hash);
        await destination.put(data);
        bytes += data.length;
        inventory.update(hash + " " + data.length + "\n");
        seen.add(hash);
      }
    }
    return { count: seen.size, bytes, sha256: inventory.digest("hex") };
  }

  async backup(db: SQL, directory: string) {
    const { backup } = await import("../archive");
    return this.save(directory, (path) => backup(db, path, "legacy-files"));
  }

  async exportScopes(
    db: SQL,
    directory: string,
    request: import("../archive/selection").Selection
  ) {
    const { exportScopes } = await import("../archive");
    return this.save(directory, (path) => exportScopes(db, path, request, "legacy-files"));
  }

  private async save(
    directory: string,
    write: (path: string) => Promise<import("../archive").Manifest>
  ) {
    await mkdir(directory, { mode: 0o700 });
    const snapshot = join(directory, "database");
    const manifest = await write(snapshot);
    const objects = await this.copyArchiveObjects(
      snapshot,
      new BinaryFiles(join(directory, "objects"))
    );
    const { finish } = await import("../recovery/manifest");
    const digest = await finish(directory, objects);
    return { manifest, objects: objects.count, digest };
  }

  // The operator must supply the digest recorded at backup time, independently
  // of the archive being recovered. A scoped export cannot replace a workspace.
  async recoverWorkspace(db: SQL, directory: string, digest: string) {
    return this.load(db, directory, { digest });
  }

  async restore(db: SQL, directory: string) {
    return this.load(db, directory);
  }

  private async load(db: SQL, directory: string, workspace?: { digest: string }) {
    const { restore } = await import("../archive");
    const { verify } = await import("../recovery/manifest");
    const completed = await verify(directory, workspace);
    const snapshot = join(directory, "database");
    const files = new BinaryFiles(join(directory, "objects"));
    const restored = await restore(
      db,
      snapshot,
      completed.database,
      async (tx) => {
        await this.protect(tx);
        const objects = await files.copyArchiveObjects(snapshot, this);
        if (
          objects.count !== completed.objects.count ||
          objects.bytes !== completed.objects.bytes ||
          objects.sha256 !== completed.objects.sha256
        )
          throw Error("Binary inventory checksum mismatch");
      },
      undefined,
      workspace ? "bulk-exact" : "incremental"
    );
    return { ...restored, objects: completed.objects.count };
  }
}
