// Trusted maintenance connection. Stop the workspace and retain its full
// database + object backup until independently checking a clean restore.
import { SQL } from "bun";
import { isAbsolute } from "node:path";
import { inlineBinaries } from "../src/engine/blobs/inline";

const dsn = process.env.STOKE_ENGINE_REHEARSAL;
const directory = process.env.STOKE_ENGINE_OBJECTS;
if (!dsn || !directory || !isAbsolute(directory) || process.argv[2] !== "--apply")
  throw Error("Supply STOKE_ENGINE_REHEARSAL, absolute STOKE_ENGINE_OBJECTS and --apply");
const db = new SQL(dsn, { max: 1 });
try {
  console.log(JSON.stringify(await inlineBinaries(db, directory)));
} finally {
  await db.close();
}
