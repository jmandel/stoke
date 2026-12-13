// Intersect the actual public Stoke page inventory with the reviewed release.
import { publicSpaces } from "./public-spaces";
import { Database } from "bun:sqlite";
const [snapshot, inventory] = Bun.argv.slice(2);
const approved = new Set(publicSpaces(snapshot));
const ids = new Set((await Bun.file(inventory).text()).trim().split("\n"));
const db = new Database(snapshot, { readonly: true });
const targets = db
  .query(
    `select id, space_key, version_number from pages where is_deleted=0
order by id=40743450 desc,space_key in ('FHIRI','FMG') desc,version_when desc,id`
  )
  .all() as any[];
const pages = targets.filter((r) => approved.has(r.space_key) && ids.has(String(r.id)));
if (!pages.length || pages.length !== ids.size) throw Error("Inventory outside reviewed release");
console.log(JSON.stringify(pages));
