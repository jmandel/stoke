// Harvest once. The public port independently selects from this archive.
import { publicSpaces } from "./public-spaces";
import { Database } from "bun:sqlite";
const [snapshot, inventory] = Bun.argv.slice(2);
if (!inventory)
  throw Error("Expected data.db and --archive or a file of reviewed page IDs");
const archive = inventory === "--archive";
const approved = new Set(publicSpaces(snapshot));
const ids = archive
  ? null
  : new Set((await Bun.file(inventory).text()).trim().split("\n"));
const db = new Database(snapshot, { readonly: true });
const targets = db
  .query(
    `
  SELECT p.id,p.space_key,p.version_number
  FROM pages p JOIN spaces s ON s.space_key=p.space_key
  WHERE p.is_deleted=0 AND upper(p.space_key)<>'HL7BM'
    AND s.default_included=1 AND s.excluded_reason IS NULL
    AND s.space_type='global' AND s.space_status='current'
    AND NOT EXISTS (SELECT 1 FROM excluded_pages e WHERE e.id=p.id)
    AND NOT EXISTS (SELECT 1 FROM json_each(p.ancestors_json) a JOIN excluded_pages e
                    ON e.id=json_extract(a.value,'$.id'))
  ORDER BY p.id=40743450 DESC,p.space_key IN ('FHIRI','FMG') DESC,p.version_when DESC,p.id
`
  )
  .all() as { id: number; space_key: string; version_number: number }[];
db.close();
const pages = ids
  ? targets.filter((r) => approved.has(r.space_key) && ids.has(String(r.id)))
  : targets.sort(
      (a, b) =>
        Number(approved.has(b.space_key)) - Number(approved.has(a.space_key))
    );
if (!pages.length || (ids && pages.length !== ids.size))
  throw Error("Inventory outside reviewed release");
console.log(JSON.stringify(pages));
