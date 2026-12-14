import { activityDocument, events, seedId } from "./archive";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { eligible } from "./project";

// One MVCC snapshot. HAPI stores identity and tags outside the JSON.
// Base64 is only a record framing device, including for multiline JSON.
const sql = `
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL TIME ZONE 'UTC';
select transaction_timestamp();
select r.fhir_id,v.res_ver,v.res_updated,r.res_type,v.res_encoding,'archive',
  replace(encode(convert_to(v.res_text_vc,'UTF8'),'base64'),chr(10),'')
from hfj_resource r join hfj_res_ver v using(res_id,res_ver)
where r.res_type='List' and r.fhir_id='${seedId}' and r.res_deleted_at is null;
select r.fhir_id,v.res_ver,v.res_updated,r.res_type,v.res_encoding,'archive',
  replace(encode(convert_to(v.res_text_vc,'UTF8'),'base64'),chr(10),'')
from hfj_resource r join hfj_res_ver v using(res_id,res_ver)
where r.res_type='DocumentReference' and r.fhir_id like '${seedId}-%' and r.res_deleted_at is null
and not exists (select 1 from hfj_res_tag t join hfj_tag_def d using(tag_id) where t.res_id=r.res_id and d.tag_type=2);
select r.fhir_id, v.res_ver, v.res_updated, r.res_type, v.res_encoding,
  case when r.has_tags then (select coalesce(json_agg(json_build_array(d.tag_type,d.tag_system,d.tag_code)),'[]')
   from hfj_res_tag t join hfj_tag_def d using(tag_id) where t.res_id=r.res_id) else '[]' end,
  replace(encode(convert_to(v.res_text_vc,'UTF8'),'base64'),chr(10),'')
from hfj_resource r left join hfj_res_ver v using(res_id,res_ver)
where r.res_deleted_at is null and r.res_type in ('Task','Composition','Communication','Provenance','Questionnaire','QuestionnaireResponse','Basic','Group','MeasureReport','List');
select r.fhir_id,v.res_ver,v.res_updated,r.res_type,v.res_encoding,'historical',
  replace(encode(convert_to(v.res_text_vc,'UTF8'),'base64'),chr(10),'')
from hfj_resource r join hfj_res_ver v using(res_id)
where r.res_type='Composition' and r.res_deleted_at is null and v.res_deleted_at is null
  and v.res_ver<r.res_ver and not v.has_tags;
COMMIT;`;

export async function extract(
  start: (snapshot: string) => void,
  visit: (r: any, historical: boolean) => void | Promise<void>
) {
  const db = process.env.ANALYTICS_DB_CONTAINER || "stoke-workspace-db-1";
  if (!/^[-\w]+$/.test(db)) throw Error("Invalid database container");
  const port = Number(process.env.ANALYTICS_HAPI_PORT || (db === "stoke-workspace-db-1" ? 8196 : 8197));
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error("Invalid local HAPI port");
  const proc = Bun.spawn(
    [
      "docker",
      "exec",
      "-i",
      "-e",
      "PGOPTIONS=-c default_transaction_read_only=on",
      db,
      "psql",
      "-U",
      "hapi",
      "-d",
      "hapi",
      "-X",
      "-qAt",
      "-v",
      "ON_ERROR_STOP=1",
      "-F",
      "\t",
      "-v",
      "FETCH_COUNT=100",
      "-f",
      "-",
    ],
    { stdin: new Blob([sql]), stdout: "pipe", stderr: "inherit" }
  );
  const current = new Set<string>();
  const pendingDocs = new Set<string>();
  let first = true;
  try {
    for await (const line of createInterface({ input: Readable.fromWeb(proc.stdout as any) })) {
      if (first) {
        first = false;
        start(new Date(line).toISOString());
        continue;
      }
      const [id, versionId, date, type, encoding, tags, text] = line.split("\t");
      if (!id || !text || encoding !== "JSON")
        throw Error("Unrecognized HAPI storage encoding or missing current version: " + type);
      const r = JSON.parse(Buffer.from(text, "base64").toString());
      if (r.resourceType !== type) throw Error("Unexpected resource type");
      r.id = id;
      r.meta = { ...r.meta, versionId, lastUpdated: new Date(date).toISOString() };
      if (tags === "archive") {
        if (type === "List") for (const e of r.entry || []) pendingDocs.add(e.item.reference);
        if (type === "DocumentReference" && pendingDocs.delete("DocumentReference/" + id)) {
          if (r.status !== "current" || r.meta.security?.length) throw Error("Unavailable activity document");
          const document = await activityDocument(r, async path => {
            const res = await fetch("http://127.0.0.1:"+port+"/fhir/"+path, {
              redirect:"error", headers:{accept:"application/fhir+json"}, signal:AbortSignal.timeout(30000),
            });
            if (!res.ok) throw Error("Activity archive read failed ("+res.status+")");
            return res.json();
          });
          for (const event of events(document)) {
            const pending = visit(event, false);
            if (pending) await pending;
          }
        }
        continue;
      }
      for (const [kind, system, code] of tags === "historical" ? [] : JSON.parse(tags)) {
        if (kind === 1) (r.meta.profile ??= []).push(code);
        else if (kind === 0 || kind === 2) (r.meta[kind === 2 ? "security" : "tag"] ??= []).push({ system, code });
        else throw Error("Unrecognized tag type");
      }
      if (!eligible(r)) continue;
      const historical = tags === "historical";
      if (historical && !current.has(id)) continue;
      if (type === "Composition") current.add(id);
      const pending = visit(r, historical);
      if (pending) await pending;
    }
    if ((await proc.exited) !== 0 || first || pendingDocs.size) throw Error("Database stream incomplete");
  } finally {
    proc.kill();
  }
}
