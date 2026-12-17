import { backfillModifiers } from "../src/engine/generations/modifiers";
// Offline upgrade for native databases created before outline or decimal postings.
// Fresh imports use indexedValues and need no separate tree build.
import { SQL } from "bun";
import { projectPage } from "../src/engine/generations/project";
import {
  generation,
  preDecimalGeneration,
  preOutlineGeneration,
  prePresenceGeneration,
  preSystemTokenGeneration,
} from "../src/engine/metadata";
import { backfillPresence, backfillSystemTokens } from "./engine-presence";
import { refreshTaskTermsView, refreshTermDates } from "../src/engine/generations";
import { outlineTerm } from "../src/engine/search/text";
import { parseRevision } from "../src/engine/wire";

export async function upgradeOutlines(db: SQL) {
  const index = await Bun.file(
    import.meta.dir + "/../src/engine/search/outline.sql"
  ).text();
  const compositionTerms = await Bun.file(import.meta.dir + "/../src/engine/search/composition-terms.sql").text();
  const compositions = await Bun.file(import.meta.dir + "/../src/engine/search/composition-list.sql").text();
  return db.begin(async (tx) => {
    await tx`set local row_security=off`;
    const [state] = await tx`select building from index_state for update`;
    if (state.building)
      throw Error("Finish or discard the in-progress index build first");
    const builds = await tx`select slot,definition from index_build`;
    if (
      builds.some(
        (b: any) =>
          ![
            generation,
            preOutlineGeneration,
            preDecimalGeneration,
            prePresenceGeneration,
            preSystemTokenGeneration,
          ].includes(b.definition)
      )
    )
      throw Error("Unrecognized extraction generation. Use the full rebuild.");
    let added = 0;
    if (builds.some((b: any) => b.definition !== generation)) {
      await refreshTermDates(tx);
      await refreshTaskTermsView(tx);
    }
    for (const build of builds) {
      if (build.definition === generation) continue;
      if (build.definition === preOutlineGeneration || build.definition === preDecimalGeneration) {
        // Rank is the only source decimal in generations 3 and 4. Rebuild
        // entire affected heads since distinct scales may add an ordinal.
        await tx`declare ranked no scroll cursor for
          select h.key,h.version,v.scope,v.body,false as deleted,null as projected
          from index_head h join revision v using(key,version)
          where h.slot=${build.slot} and exists (
            select from indexed_term t where t.slot=h.slot and t.key=h.key and t.code='rank'
          )`;
        for (;;) {
          const rows = await tx`fetch forward 64 from ranked`;
          if (!rows.length) break;
          await projectPage(tx, build.slot, rows, "stage");
        }
        await tx`close ranked`;
      }
      if (build.definition === preOutlineGeneration) {
        await tx`declare pages no scroll cursor for
          select h.key,v.scope,v.body,
            (select coalesce(max(t.ordinal)+1,0) from indexed_term t
             where t.slot=h.slot and t.key=h.key) as ordinal
          from index_head h join revision v using(key,version)
          where h.slot=${build.slot} and h.key >= 'Composition/' and h.key < 'Composition0'
            and v.body is not null`;
        for (;;) {
          const rows = await tx`fetch forward 256 from pages`;
          const terms = [];
          for (const { key, scope, body, ordinal } of rows) {
            const term = outlineTerm(parseRevision(body));
            if (term)
              terms.push({
                key,
                scope,
                ordinal,
                slot: build.slot,
                code: term.code,
                system: term.system,
                value: term.value,
              });
          }
          if (terms.length) await tx`insert into indexed_term ${tx(terms)}`;
          added += terms.length;
          if (rows.length < 256) break;
        }
        await tx`close pages`;
      }
      if (build.definition !== preSystemTokenGeneration)
        await backfillPresence(tx, build.slot);
      await backfillSystemTokens(tx, build.slot);
      await backfillModifiers(tx, build.slot);
      await tx`update index_build set definition=${generation} where slot=${build.slot}`;
    }
    await tx.unsafe(index).simple();
    const [listing] = await tx`select to_regclass('public.composition_listing') as present`;
    if (!listing.present) {
      // Replacing the fold in isolation leaves existing trigram keys stale.
      // The full upgrade refreshes listings and indexes in all retained slots.
      const [fold] = await tx`select to_regprocedure('public.fold_string(text)') is not null as present`;
      if (!fold.present)
        await tx.unsafe(await Bun.file(import.meta.dir + "/../src/engine/search/fold-string.sql").text()).simple();
      await tx.unsafe(compositionTerms + "\n" + compositions).simple();
    }
    // Retire the public-only cache only after all retained slots are ready.
    await tx`drop trigger if exists changed_page on resource`;
    await tx`drop function if exists mark_page_projection()`;
    await tx`drop table if exists public_page_tree`;
    if (builds.some((b: any) => b.definition !== generation))
      await tx`update index_state set stamp=gen_random_uuid()`;
    return added;
  });
}
if (import.meta.main) {
  const url = new URL(process.env.STOKE_ENGINE_REHEARSAL!);
  if (
    url.hostname !== "127.0.0.1" ||
    !/^\/journey_[a-f0-9]{32}$/.test(url.pathname) ||
    process.env.STOKE_DEMO !== "1"
  )
    throw Error("Expected local demo");
  const db = new SQL(url.href);
  try {
    console.log("Indexed outlines", await upgradeOutlines(db));
  } finally {
    await db.close();
  }
}
