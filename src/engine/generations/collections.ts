import { formPlacements } from "../search/text";
import type { TransactionSQL } from "bun";
import { collectionReferenceUrl, responseCollection } from "../../forms/collection";
import { isPageSubmission } from "../../forms/model";
import {
  defaultGeneration18,
  generation,
  preCollectionGeneration,
  preStructuredGeneration,
  preTrackEventGeneration,
} from "../metadata";
import { parseRevision } from "../wire";
import { reprojectKinds } from "./project";

// The only new expressions in generation 16 are Basic.collection-home,
// Basic.collection-questionnaire and QuestionnaireResponse.collection.
// Generation 17 adds Composition.structured-questionnaire.
// Generation 18 adds Composition.track-event.
// Default catalog only. A different extractor needs its own migration proof.
export const collectionGeneration = defaultGeneration18;

export async function upgradeCollections(tx: TransactionSQL, install = false) {
  await tx`set local row_security=off`;
  if (install) await tx`lock table write_gate in share mode`;
  const [state] = await tx`select active,building,definition from index_state join index_build on slot=active
    ${install ? tx`for update` : tx``}`;
  if (state?.building) throw Error("An index build is already running");
  if (
    generation !== collectionGeneration ||
    ![preCollectionGeneration, preStructuredGeneration, preTrackEventGeneration, generation].includes(
      state?.definition,
    )
  )
    throw Error("Unknown collection transition. Use a full rebuild.");
  const source = state.definition;
  if (source === generation) return { source, target: generation, changed: false };

  // Generation 16 already has placements. Only pages carrying the new
  // extension need new terms. Include escaped JSON to avoid missing URLs.
  const candidates = await tx`select h.key from index_head h join revision v using(key,version)
    where h.slot=${state.active} and h.key>'Composition/' and h.key<'Composition0'
      and v.key>'Composition/' and v.key<'Composition0'
      and (strpos(v.body,'track-event')>0 or strpos(v.body,chr(92)||'u')>0
        or (${source !== preTrackEventGeneration}::boolean and strpos(v.body,'structured-questionnaire')>0))`;
  const pageKeys = new Set<string>(candidates.map((r: any) => r.key));
  const responseKeys: string[] = [];
  let legacySubmissions = 0,
    basicCount = 0,
    placementCount = 0;
  if (source === preCollectionGeneration) {
    // Most responses belong to issue and ballot workflows. Those records have
    // no collection extension so their terms and ordinals are unchanged.
    // Include escaped JSON so the cheap text prefilter cannot miss an exact URL.
    const url = collectionReferenceUrl;

    await tx`declare collection_candidates no scroll cursor for
    select h.key, v.body from index_head h join revision v using(key,version)
    where h.slot=${state.active} and h.key>'QuestionnaireResponse/' and h.key<'QuestionnaireResponse0'
      and v.key>'QuestionnaireResponse/' and v.key<'QuestionnaireResponse0'
      and (strpos(v.body,'form-collection')>0 or strpos(v.body,'page-form-submission')>0
        or strpos(v.body,chr(92)||'u')>0)`;
    for (;;) {
      const batch = await tx`fetch forward 256 from collection_candidates`;
      if (!batch.length) break;
      for (const { key, body } of batch) {
        const r = parseRevision(body);
        if (r.extension?.some((e: any) => e.url === url)) responseKeys.push(key);
        if (isPageSubmission(r) && !responseCollection(r)) legacySubmissions++;
      }
    }
    await tx`close collection_candidates`;
    const [basics] = await tx`select count(*)::int as n from index_head
    where slot=${state.active} and key>'Basic/' and key<'Basic0'`;
    const pages = await tx`select h.key,v.body from index_head h join revision v using(key,version)
      where h.slot=${state.active} and h.key>'Composition/' and h.key<'Composition0'
        and v.key>'Composition/' and v.key<'Composition0' and (v.body like '%page-form%' or strpos(v.body,chr(92)||'u')>0)`;
    const placements = pages.filter((p: any) => formPlacements(parseRevision(p.body)).size).map((p: any) => p.key);
    basicCount = basics.n;
    placementCount = placements.length;
    for (const key of placements) pageKeys.add(key);
  }
  const plan = {
    source,
    target: generation,
    placements: placementCount,
    pages: pageKeys.size,
    basics: basicCount,
    responses: responseKeys.length,
    legacySubmissions,
    changed: false,
  };
  if (!install) return plan;
  if (legacySubmissions) throw Error("Review " + legacySubmissions + " legacy page submissions before cutover");
  if (basicCount) await reprojectKinds(tx, state.active, ["Basic"]);
  if (pageKeys.size)
    await reprojectKinds(
      tx,
      state.active,
      ["Composition"],
      tx`h.key in (select jsonb_array_elements_text(${JSON.stringify([...pageKeys])}::text::jsonb))`,
    );
  if (responseKeys.length)
    await reprojectKinds(
      tx,
      state.active,
      ["QuestionnaireResponse"],
      tx`h.key in (select jsonb_array_elements_text(${JSON.stringify(responseKeys)}::text::jsonb))`,
    );
  await tx`update index_build set definition=${generation} where slot=${state.active}`;
  await tx`update index_state set stamp=gen_random_uuid()`;
  return { ...plan, changed: true };
}
