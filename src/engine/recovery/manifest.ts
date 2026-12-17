import { actionState } from "../metadata/composite";
import { createHash } from "node:crypto";
import { open, readFile, rename } from "node:fs/promises";
import { dirname, join } from "node:path";
import fhirpath from "fhirpath";
import { SEARCH_PARAMS, searchParameter } from "../../conformance/search-params";
import { generation } from "../metadata";
import core from "../metadata/r4.json";
import wire from "../wire/r4.json";

const format = "stoke-workspace-backup-v1";
const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const definitions = () =>
  JSON.stringify({
    generation,
    fhirpath: fhirpath.version,
    wire,
    core,
    stoke: [...SEARCH_PARAMS.map(searchParameter),actionState],
  }) + "\n";
export type Inventory = { count: number; bytes: number; sha256: string };
type Completion = {
  format: typeof format;
  database: string;
  definitions: string;
  objects: Inventory;
};

async function syncDirectory(path: string) {
  const dir = await open(path, "r");
  try {
    await dir.sync();
  } finally {
    await dir.close();
  }
}
async function write(path: string, data: string) {
  const file = await open(path, "wx", 0o600);
  try {
    await file.writeFile(data);
    await file.sync();
  } finally {
    await file.close();
  }
}

// Only the root manifest means that database, definitions and all bytes are durable.
export async function finish(dir: string, objects: Inventory) {
  const packageText = definitions();
  await write(join(dir, "definitions.json"), packageText);
  const database = join(dir, "database");
  const completed: Completion = {
    format,
    objects,
    database: sha256(await readFile(join(database, "manifest.json"))),
    definitions: sha256(packageText),
  };
  const partial = join(dir, "manifest.partial");
  const root = JSON.stringify(completed, null, 2) + "\n";
  await write(partial, root);
  await syncDirectory(database);
  if (objects.count) await syncDirectory(join(dir, "objects"));
  await syncDirectory(dir);
  await rename(partial, join(dir, "manifest.json"));
  await syncDirectory(dir);
  await syncDirectory(dirname(dir));
  return sha256(root);
}

// Authenticate the directory externally before opening it. Integrity checks
// protect against interrupted copies and corruption, not forged backups.
export async function verify(dir: string, workspace?: { digest: string }): Promise<Completion> {
  const root = await readFile(join(dir, "manifest.json"));
  if (workspace && sha256(root) !== workspace.digest) throw Error("Workspace manifest checksum mismatch");
  const completed: Completion = JSON.parse(root.toString("utf8"));
  if (completed.format !== format || !completed.objects || !/^[a-f0-9]{64}$/.test(completed.database))
    throw Error("Invalid workspace backup");
  if (
    sha256(await readFile(join(dir, "definitions.json"))) !== completed.definitions ||
    completed.definitions !== sha256(definitions())
  )
    throw Error("Definition checksum or engine package mismatch");
  const db = await readFile(join(dir, "database", "manifest.json"));
  if (sha256(db) !== completed.database) throw Error("Database manifest checksum mismatch");
  const manifest = JSON.parse(db.toString("utf8"));
  if (manifest.generation !== generation) throw Error("Database manifest generation mismatch");
  if (workspace && "selection" in manifest) throw Error("Workspace recovery requires a full backup");
  return completed;
}
