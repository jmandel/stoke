// The Binary sweeper (docs/security-model.md, "Images"): every hour, delete the Binaries older
// than a day that no current resource refers to. People paste an image and then delete the
// line, or cancel the edit; those uploads would otherwise stay forever.
//
// Conservative by design: "referenced" means /fhir/Binary/<id> appears anywhere in the current
// version of any workspace resource (issues, comments, pages and their drafts, forms, responses,
// spaces, sprints and filters, and accounts: a ported account's photo), not only in the resource named by the image's securityContext,
// so an image copied into another issue is kept too. Any read that fails stops the sweep with
// nothing deleted. Right before each delete, the resources written since the scan began are
// searched again (`_lastUpdated`), so an image pasted during the sweep is kept; if that re-check
// fails, the image is kept too. Old versions are not looked at: an image removed from a page's current
// version goes, and that page's older versions show a broken image (the trade-off for not
// keeping every image ever pasted). A deleted Binary is expunged (its bytes leave the database)
// along with the Provenance of its upload.
import { binaryIdsIn } from "./model";

/** Current versions of these types are searched for references. */
export const SCAN_TYPES = ["Task", "Communication", "Composition", "DocumentReference", "Questionnaire", "QuestionnaireResponse", "Group", "Basic", "Practitioner"];
export const SWEEP_MIN_AGE_MS = 24 * 3600_000;
export const SWEEP_EVERY_MS = 3600_000;

export interface SweepOptions {
  upstream: string;
  /** The clock (tests move it forward). */
  now?: number;
  /** Only Binaries last updated longer ago than this are candidates. */
  minAgeMs?: number;
  /** Only these Binary ids are candidates (tests on a shared server use this). */
  only?: Iterable<string>;
  log?: (msg: string) => void;
  /** Runs after the scan, before the deletes (tests add a reference here). */
  afterScan?: () => Promise<void>;
}

async function get(url: string): Promise<string> {
  const r = await fetch(url, { headers: { accept: "application/fhir+json", "cache-control": "no-cache" } });
  if (!r.ok) throw new Error(`GET ${url}: ${r.status}`);
  return r.text();
}
/** Every page of a search, as raw JSON text. */
async function* pages(first: string): AsyncGenerator<string> {
  for (let url: string | undefined = first, n = 0; url; n++) {
    // A scan cut short would miss references and delete images still in use: stop the sweep instead.
    if (n >= 10_000) throw new Error(`more than 10000 pages of ${first}`);
    const text = await get(url);
    yield text;
    url = JSON.parse(text).link?.find((l: any) => l.relation === "next")?.url;
  }
}

/** Writes this long before the scan began are re-checked too (clock differences with the FHIR server). */
const RECHECK_MARGIN_MS = 10 * 60_000;

/**
 * Does any current resource of the scanned types, last updated at or after `since`, mention
 * /fhir/Binary/<id>? A reference written after the scan began must be in such a resource. (HAPI
 * has no full-text search here: `_content` and `_text` answer HAPI-1192, fulltext not enabled;
 * so the search is by `_lastUpdated` and the text is matched here.)
 */
async function referencedSince(upstream: string, id: string, since: string): Promise<boolean> {
  for (const type of SCAN_TYPES) {
    for await (const text of pages(`${upstream}/${type}?_lastUpdated=ge${encodeURIComponent(since)}&_count=500`)) if (binaryIdsIn(text).has(id)) return true;
  }
  return false;
}

/** One sweep. Resolves to the ids deleted and the candidates kept because something refers to them. */
export async function sweepBinaries(o: SweepOptions): Promise<{ deleted: string[]; kept: string[] }> {
  const log = o.log ?? ((m: string) => console.log(m));
  const cutoff = new Date((o.now ?? Date.now()) - (o.minAgeMs ?? SWEEP_MIN_AGE_MS)).toISOString();
  const only = o.only ? new Set(o.only) : undefined;
  const candidates: string[] = [];
  for await (const text of pages(`${o.upstream}/Binary?_lastUpdated=lt${encodeURIComponent(cutoff)}&_elements=id&_count=500`)) {
    for (const e of JSON.parse(text).entry || []) if (e.resource?.id && (!only || only.has(e.resource.id))) candidates.push(e.resource.id);
  }
  if (!candidates.length) return { deleted: [], kept: [] };
  // Anything written from here on may gain a reference the scan below does not see; the re-check
  // before each delete looks at it. The margin covers clock differences with the FHIR server.
  const scanStart = new Date(Date.now() - RECHECK_MARGIN_MS).toISOString();
  const referenced = new Set<string>();
  for (const type of SCAN_TYPES) {
    for await (const text of pages(`${o.upstream}/${type}?_count=500`)) for (const id of binaryIdsIn(text)) referenced.add(id);
  }
  await o.afterScan?.();
  const kept = candidates.filter((id) => referenced.has(id));
  const deleted: string[] = [];
  for (const id of candidates.filter((id) => !referenced.has(id))) {
    // Right before the delete: is it referenced now by something written since the scan began?
    try {
      if (await referencedSince(o.upstream, id, scanStart)) {
        kept.push(id);
        log(`image sweeper: kept Binary/${id}: referenced by a resource written during the sweep`);
        continue;
      }
    } catch (e) {
      log(`image sweeper: kept Binary/${id}: the re-check before deleting failed (${(e as Error).message})`);
      continue;
    }
    try {
      // HAPI won't delete a resource still referenced, so the upload's Provenance goes with it.
      const provs = JSON.parse(await get(`${o.upstream}/Provenance?target=Binary/${id}&_elements=id&_count=100`)).entry || [];
      const r = await fetch(o.upstream, {
        method: "POST", headers: { "content-type": "application/fhir+json", accept: "application/fhir+json" },
        body: JSON.stringify({ resourceType: "Bundle", type: "transaction", entry: [
          ...provs.map((e: any) => ({ request: { method: "DELETE", url: `Provenance/${e.resource.id}` } })),
          { request: { method: "DELETE", url: `Binary/${id}` } },
        ] }),
      });
      if (!r.ok) throw new Error(`delete: ${r.status} ${(await r.text()).slice(0, 200)}`);
      deleted.push(id);
      // The bytes leave the database only when the deleted versions are expunged.
      const x = await fetch(`${o.upstream}/Binary/${id}/$expunge`, {
        method: "POST", headers: { "content-type": "application/fhir+json", accept: "application/fhir+json" },
        body: JSON.stringify({ resourceType: "Parameters", parameter: [{ name: "expungeDeletedResources", valueBoolean: true }, { name: "expungePreviousVersions", valueBoolean: true }] }),
      });
      log(`image sweeper: deleted unreferenced Binary/${id} (uploaded before ${cutoff})${x.ok ? "" : `; expunge failed (${x.status}), its bytes stay in the history`}`);
    } catch (e) {
      log(`image sweeper: could not delete Binary/${id}: ${(e as Error).message}`);
    }
  }
  return { deleted, kept };
}

/** Sweep every hour (the first a few minutes after start). Errors are logged; nothing is deleted on a failed scan. */
export function startSweeper(o: SweepOptions & { everyMs?: number }) {
  const run = () => sweepBinaries(o).catch((e) => console.error(`image sweeper: sweep skipped: ${(e as Error).message}`));
  setTimeout(run, 5 * 60_000).unref?.();
  setInterval(run, o.everyMs ?? SWEEP_EVERY_MS).unref?.();
}
