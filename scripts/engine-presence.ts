import { backfillModifiers } from "../src/engine/generations/modifiers";
// Offline backfill for native databases created before complex-value
// presence exceptions (generation 6, @present) and system-only token
// postings (generation 7, @system).
// Fresh imports use indexedValues and need no separate backfill.
// Preserve the legacy @present and @system order. The modifier suffix is
// written after both backfills and before publication.
import { SQL, type TransactionSQL } from "bun";
import {
  generation,
  prePresenceGeneration,
  preSystemTokenGeneration,
  presenceTerms,
  systemTokenTerms,
} from "../src/engine/metadata";
import { parseRevision } from "../src/engine/wire";
import { refreshTaskTermsView, refreshTermDates } from "../src/engine/generations";

export async function backfillPresence(tx: TransactionSQL, slot: string) {
  let added = 0;
  await tx`declare presence_revisions no scroll cursor for
    select h.key, v.scope, v.body
    from index_head h join revision v using(key, version)
    where h.slot = ${slot} and v.body is not null
      and not exists (
        select from indexed_term t where t.slot = h.slot and t.key = h.key and t.code = '@present'
      )
    order by h.key`;
  for (;;) {
    const rows = await tx`fetch forward 256 from presence_revisions`;
    if (!rows.length) break;
    const pending = [];
    for (const { key, scope, body } of rows) {
      const extra = presenceTerms(parseRevision(body));
      if (extra.length) pending.push({ key, scope, fields: extra.map(term => term.value) });
    }
    // The vast majority of resources emit no exception. Probe the end of
    // the existing postings only for affected keys. Ordinality preserves
    // the extractor's field order even across multiple exceptions.
    if (pending.length) {
      const result = await tx`insert into indexed_term (slot,key,scope,ordinal,code,value)
        select ${slot}, p.key, p.scope, last_ordinal + n, '@present', field
        from jsonb_to_recordset(${JSON.stringify(pending)}::text::jsonb)
          as p(key text, scope text, fields text[])
        cross join lateral (
          select coalesce(max(t.ordinal), -1) as last_ordinal
          from indexed_term t where t.slot=${slot} and t.key=p.key
        ) as tail
        cross join lateral unnest(p.fields) with ordinality as f(field,n)`;
      added += result.count;
    }
    if (rows.length < 256) break;
  }
  // Rollback closes the cursor on error. A second statement in an aborted
  // transaction would mask the original database error.
  await tx`close presence_revisions`;
  return added;
}

export async function backfillSystemTokens(tx: TransactionSQL, slot: string) {
  let added = 0;
  await tx`declare system_token_revisions no scroll cursor for
    select h.key, v.scope, v.body
    from index_head h join revision v using(key, version)
    where h.slot = ${slot} and v.body is not null
      and not exists (
        select from indexed_term t where t.slot = h.slot and t.key = h.key and t.code = '@system'
          and not starts_with(t.value, '@ref-id:')
      )
    order by h.key`;
  for (;;) {
    const rows = await tx`fetch forward 256 from system_token_revisions`;
    if (!rows.length) break;
    const pending = [];
    for (const { key, scope, body } of rows) {
      // Modifier postings come after every legacy ordinal, even when the
      // reference occurs first in the resource or in the parameter catalog.
      const extra = systemTokenTerms(parseRevision(body)).filter(
        (term) => !term.value.startsWith("@ref-id:")
      );
      if (extra.length) {
        pending.push({
          key,
          scope,
          items: extra.map((term) => ({ field: term.value, system: term.system! })),
        });
      }
    }
    if (pending.length) {
      const result = await tx`insert into indexed_term (slot,key,scope,ordinal,code,value,system)
        select ${slot}, p.key, p.scope, last_ordinal + item.n, '@system', item.field, item.system
        from jsonb_to_recordset(${JSON.stringify(pending)}::text::jsonb)
          as p(key text, scope text, items jsonb)
        cross join lateral (
          select coalesce(max(t.ordinal), -1) as last_ordinal
          from indexed_term t where t.slot=${slot} and t.key=p.key
        ) as tail
        cross join lateral (
          select (e->>'field') as field, (e->>'system') as system, n
          from jsonb_array_elements(p.items) with ordinality as j(e, n)
        ) as item`;
      added += result.count;
    }
    if (rows.length < 256) break;
  }
  await tx`close system_token_revisions`;
  const [listing] = await tx`select to_regclass('public.task_listing') is not null as present`;
  if (listing.present) {
    // Drive from the sparse postings, including already projected heads in
    // older outline upgrades. Keep the affected key set inside PostgreSQL.
    await tx`with affected as materialized (
      select distinct key from indexed_term
      where slot=${slot} and code='@system' and value='business-status'
        and folded_digest=md5('business-status')::uuid
        and key >= 'Task/' and key < 'Task0'
    )
    update public.task_listing l set business_status = t.business_status
    from affected a cross join lateral (
      select business_status from public.task_terms
      where slot=${slot} and key=a.key offset 0
    ) t
    where l.slot=${slot} and l.key=a.key
      and l.business_status is distinct from t.business_status`;
  }
  return added;
}

export async function upgradePresence(db: SQL) {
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
            prePresenceGeneration,
            preSystemTokenGeneration,
          ].includes(b.definition)
      )
    )
      throw Error("Unrecognized extraction generation. Use the full rebuild.");
    let added = 0;
    let upgraded = false;
    if (builds.some((b: any) => b.definition !== generation)) {
      await refreshTermDates(tx);
      await refreshTaskTermsView(tx);
    }
    for (const build of builds) {
      if (build.definition === generation) continue;
      if (build.definition === prePresenceGeneration)
        added += await backfillPresence(tx, build.slot);
      added += await backfillSystemTokens(tx, build.slot);
      await backfillModifiers(tx, build.slot);
      await tx`update index_build set definition=${generation} where slot=${build.slot}`;
      upgraded = true;
    }
    if (upgraded) await tx`update index_state set stamp=gen_random_uuid()`;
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
    console.log("Indexed presence exceptions", await upgradePresence(db));
  } finally {
    await db.close();
  }
}
