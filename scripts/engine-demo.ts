// Run only with an isolated demo database. Refuse credentials for an external
// database and never obtain data from another FHIR server at request time.
import { FHIR_BASE } from "../src/serverOrigin";
import { SQL } from "bun";
import { BinaryFiles } from "../src/engine/blobs";
import { requireInlineBinaries } from "../src/engine/blobs/inline";
import { initialize, seed } from "../src/engine/store";
import { requireGeneration } from "../src/engine/generations";
import { projectRevision } from "../src/engine/commit";
import { parseResource } from "../src/engine/wire";
import { onTermination } from "../src/serverDrain";
import { startBridge } from "./engine-bridge";
const dsn = new URL(process.env.STOKE_ENGINE_REHEARSAL!);
if (
  dsn.hostname !== "127.0.0.1" ||
  !/^\/journey_[a-f0-9]{32}$/.test(dsn.pathname) ||
  process.env.STOKE_DEMO !== "1" ||
  process.env.STOKE_DEMO_BIND !== "127.0.0.1"
)
  throw Error("Expected isolated preview");
const db = new SQL(dsn.href, { max: 8 });
if (process.argv[2] === "seed") {
  const file = Bun.file(process.argv[3]!);
  const resources = new Map<string, any>();
  const counts: Record<string, number> = {};
  let errors = 0;
  for (const line of (await file.text()).split("\n")) {
    if (!line.trim()) continue;
    const r = parseResource(line);
    if (
      ![
        "Group",
        "Basic",
        "Task",
        "Composition",
        "Questionnaire",
        "Practitioner",
        "Appointment",
        "Organization",
        "PractitionerRole",
        "QuestionnaireResponse",
      ].includes(r.resourceType) ||
      r.meta?.security?.length
    )
      throw Error("Unexpected resource or label: " + r.resourceType);
    if (r.resourceType === "PractitionerRole" && !r.id.startsWith("sim-ballot-")) throw Error("Real role");
    if (r.resourceType === "Composition" && r.status !== "final") throw Error("Not a published page");
    const key = r.resourceType + "/" + r.id;
    if (resources.has(key)) continue;
    if (r.meta) {
      delete r.meta.versionId;
      delete r.meta.source;
    }
    try {
      projectRevision(r, 1, "public");
    } catch (e) {
      if (++errors < 5) console.error(key, String(e).slice(0, 150));
      continue;
    }
    resources.set(key, { resource: r, scope: "public" });
    counts[r.resourceType] = (counts[r.resourceType] ?? 0) + 1;
  }
  console.log({ errors, counts });
  if (errors || !counts.Task || !counts.Group || !counts.Composition) throw Error("Invalid preview snapshot");
  await initialize(db);
  await seed(db, resources.values(), 150);
  await db.close();
} else {
  const [listing] = await db`select count(*)::int as columns from pg_attribute
    where attrelid=to_regclass('public.task_listing') and not attisdropped
      and attname in ('workgroups','specifications','workgroup','specification')`;
  if (listing.columns !== 4)
    throw Error("Upgrade the native database with scripts/engine-rebuild-task-list.sql before starting Stoke");
  const [lookup] = await db`select to_regprocedure('public.title_hits(text,text,integer,text[],text)') is not null
    and to_regclass('public.discovery_typed_title_folded') is not null as ready`;
  if (!lookup.ready || !(await db`select public.fold_string('O’Brien  FHIR')='obrien fhir' as ready`)[0].ready)
    throw Error("Run src/engine/search/upgrade-fold-string.sql with psql before starting Stoke");
  const objectsDir = process.env.STOKE_ENGINE_OBJECTS?.trim();
  if (objectsDir && !objectsDir.startsWith("/"))
    throw Error("STOKE_ENGINE_OBJECTS must be an absolute path");
  const files = objectsDir ? new BinaryFiles(objectsDir) : undefined;
  await db.begin(async tx => {
    await requireGeneration(tx);
    if (!files) await requireInlineBinaries(tx);
  });
  const { engine, backend } = startBridge(db, FHIR_BASE, files);
  process.env.FHIR_UPSTREAM = engine.base;
  const { stopApplication } = await import("../server");
  onTermination(async () => {
    await stopApplication();
    await backend.stop(false);
    await db.close();
  });
}
