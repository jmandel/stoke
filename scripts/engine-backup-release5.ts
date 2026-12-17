// Operator command for a running native preview. Use its existing service
// environment and a verified copy of the deployed release for the exporter.
import { SQL } from "bun";
import { isAbsolute, join, resolve } from "node:path";
import { BinaryFiles } from "../src/engine/blobs";
import { backupRelease5, release5 } from "../src/engine/generations/release5";

const [source, expectedBuild, destination] = process.argv.slice(2);
if (!source || !destination || !/^[a-f0-9]{16}$/.test(expectedBuild) ||
  expectedBuild !== process.env.STOKE_BUILD_ID)
  throw Error("Supply the verified source checkout, matching deployed build ID and a new archive directory");
const dsn = URL.parse(process.env.STOKE_ENGINE_REHEARSAL ?? "");
const objects = process.env.STOKE_ENGINE_OBJECTS;
if (!dsn || dsn.hostname !== "127.0.0.1" || !/^\/journey_[0-9a-f]{32}$/.test(dsn.pathname) ||
    !objects || !isAbsolute(objects) || process.env.STOKE_DEMO !== "1" ||
    process.env.STOKE_DEMO_BIND !== "127.0.0.1") throw Error("Expected the local native preview configuration");

const load = (path: string) => import(join(resolve(source), "src/engine", path));
if ((await load("metadata/index.ts")).generation !== release5) throw Error("Wrong source generation");
const release = {
  backup: (await load("archive/index.ts")).backup,
  finish: (await load("recovery/manifest.ts")).finish,
};
const db = new SQL(dsn.href, { max: 1 });
try {
  await db.unsafe("set default_transaction_read_only=on");
  await db.unsafe("set lock_timeout='3s'");
  await db.unsafe("set max_parallel_workers_per_gather=0");
  await db.unsafe("set temp_file_limit='3000MB'");
  const [active] = await db`select definition from index_state s join index_build b on b.slot=s.active`;
  if (active.definition !== release5) throw Error("Wrong database generation");
  const { manifest, objects: count, digest } = await backupRelease5(
    db, new BinaryFiles(objects), resolve(destination), release);
  console.log(JSON.stringify({ build: expectedBuild, digest, objects: count,
    generation: manifest.generation,
    rows: Object.fromEntries(Object.entries(manifest.files).map(([name, file]) => [name, file.rows])),
  }));
} finally {
  await db.close();
}
