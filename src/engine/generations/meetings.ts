import type { SQL, TransactionSQL } from "bun";
import { collectionReferenceUrl, responseCollection } from "../../forms/collection";
import { isPageSubmission } from "../../forms/model";
import {
  defaultGeneration18,
  defaultGeneration19,
  defaultGeneration20,
  generation,
  preCollectionGeneration,
  preStructuredGeneration,
  preTrackEventGeneration,
} from "../metadata";
import { formPlacements } from "../search/text";
import { parseRevision } from "../wire";
import { reprojectKinds } from "./project";
import { upgradePerf, upgradePerfOnline, type OnlinePerfUpgradeOptions } from "./perf";
import {
  createIndexConcurrently,
  DEFAULT_LOCK_TIMEOUT_MS,
  dropIndexConcurrently,
  withLockTimeoutRetry,
  type LockRetryOptions,
} from "./online";

// Generation 20 adds Meetings poll/affiliation SearchParameters
// (Questionnaire.meeting, Questionnaire.poll-subject, OrganizationAffiliation.meeting),
// replaces issueAccess() JSONB only[] with SQL-native resource_owner_task RLS,
// replaces revision_references GIN with current_reference B-tree, leads exact_term
// and owner_terms with slot (+ partial answer_term & practitioner_profile_redirect),
// indexes/compacts task_count_delta, narrows guard_evidence to authority scope,
// and drops sealed/calendar-private from appointment_listing.
// Supports direct in-place upgrade from gen 19 as well as gen 15/16/17/18 clusters.
export const meetingsGeneration = defaultGeneration20;
const preMeetingGenerations = [
  preCollectionGeneration,
  preStructuredGeneration,
  preTrackEventGeneration,
  defaultGeneration18,
  defaultGeneration19,
] as const;

async function sliceSql(relPath: string, startMarker: string, endMarker?: string) {
  const sql = await Bun.file(import.meta.dir + "/" + relPath).text();
  const start = sql.indexOf(startMarker);
  const end = endMarker ? sql.indexOf(endMarker, start) : sql.length;
  if (start < 0 || end <= start) throw Error(`Missing SQL section ${startMarker} in ${relPath}`);
  return sql.slice(start, end);
}

async function applyGeneration20SchemaUpgrades(tx: TransactionSQL) {
  // 1. SQL-native resource_owner_task + refreshed visibility RLS + SECURITY DEFINER helpers.
  const [hasOwnerTask] = await tx`select to_regclass('public.resource_owner_task') is not null as present`;
  const ownerTaskDdl = await sliceSql(
    "../schema.sql",
    "-- Single-owner issue membership",
    "select install_visibility('resource');",
  );
  if (!hasOwnerTask.present) {
    await tx.unsafe(ownerTaskDdl).simple();
    // Backfill single-owner history across all Task/Communication/QuestionnaireResponse revisions.
    await tx.unsafe(`
      insert into public.resource_owner_task(key, scope, owner_task, live)
      select r.key, r.scope,
        case
          when count(distinct public.extract_owner_task(r.key, v.body)) = 1
            and bool_and(public.extract_owner_task(r.key, v.body) is not null)
          then min(public.extract_owner_task(r.key, v.body))
          else null
        end,
        not r.deleted
      from public.resource r
      join public.revision v on v.key = r.key and v.body is not null
      where r.kind in ('Task', 'Communication', 'QuestionnaireResponse')
      group by r.key, r.scope, r.deleted
      on conflict (key) do update set owner_task = excluded.owner_task, live = excluded.live;
      analyze public.resource_owner_task;
    `).simple();
  } else {
    const fnAndVis = await sliceSql(
      "../schema.sql",
      "create or replace function public.issue_owned_visible",
      "select install_visibility('resource');",
    );
    await tx.unsafe(fnAndVis).simple();
  }

  // Reinstall visible RLS policy across all public engine tables.
  await tx.unsafe(`
    do $vis$
    declare rel regclass;
    begin
      for rel in select polrelid::regclass from pg_policy p
        join pg_class c on c.oid=p.polrelid
        where c.relnamespace='public'::regnamespace and polname='visible'
          and polroles=array['engine_reader'::regrole::oid]
      loop
        execute format('drop policy visible on %s', rel);
        perform public.install_visibility(rel);
      end loop;
    end $vis$;
  `).simple();

  // Refresh SECURITY DEFINER search helpers and task_counts view if installed.
  for (const [file, fn, end] of [
    ["../search/indexed.sql", "create or replace function public.narrative_keys(", "revoke all on function public.narrative_keys"],
    ["../search/indexed.sql", "create or replace function public.title_hits(", "revoke all on function public.title_hits"],
    ["../search/task-discovery.sql", "create or replace function public.issue_context_keys(", "revoke all on function public.issue_context_keys"],
    ["../search/text-hits.sql", "create or replace function public.text_hits(", "revoke all on function public.text_hits"],
    ["../search/content.sql", "create or replace function public.content_keys(", "revoke all on function public.content_keys"],
  ] as const) {
    const procName = fn.slice("create or replace function ".length).split("(")[0];
    const [exists] = await tx`select exists(select from pg_proc p join pg_namespace n on n.oid=p.pronamespace
      where n.nspname='public' and 'public.' || p.proname = ${procName}) as present`;
    if (exists.present) await tx.unsafe(await sliceSql(file, fn, end)).simple();
  }

  // 2. task_count_delta (slot, scope) index, try_fold_task_counts, and refreshed task_counts view.
  const [hasTaskDelta] = await tx`select to_regclass('public.task_count_delta') is not null as present`;
  if (hasTaskDelta.present) {
    await tx`create index if not exists task_count_delta_slot_scope on public.task_count_delta (slot, scope)`;
    await tx.unsafe(
      await sliceSql(
        "../search/task-counts.sql",
        "create or replace function public.try_fold_task_counts(",
        "revoke all on function public.try_fold_task_counts",
      ),
    ).simple();
    await tx.unsafe(await sliceSql("../search/task-counts.sql", "create or replace view public.task_counts")).simple();
  }

  // 3. Replace full-history revision_references GIN with current_reference B-tree.
  const [hasCurRef] = await tx`select to_regclass('public.current_reference') is not null as present`;
  if (!hasCurRef.present) {
    const refSql = await Bun.file(import.meta.dir + "/../search/reference.sql").text();
    await tx.unsafe(refSql).simple();
  }

  // 4. Slot-leading exact_term (partial, deduplicated) + partial answer_term & practitioner_profile_redirect.
  const [exactDef] = await tx`select pg_get_indexdef(to_regclass('public.exact_term')) as def`;
  if (
    exactDef?.def &&
    (!exactDef.def.includes("(slot,") ||
      !exactDef.def.includes("WHERE (folded_digest IS NOT NULL)") ||
      !exactDef.def.includes("split_part(key"))
  ) {
    await tx`drop index if exists public.exact_term`;
    await tx`create index exact_term on public.indexed_term (slot,code,folded_digest,(split_part(key,'/',1))) where folded_digest is not null`;
  }
  await tx`drop index if exists public.owner_terms`;
  await tx`create index if not exists answer_term on public.indexed_term (slot,code,folded_digest,scope) where scope like 'answer-%'`;
  await tx`analyze public.indexed_term`;
  await tx.unsafe(`
    create index if not exists practitioner_profile_redirect on public.revision (key, version)
      where key >= 'Practitioner/' and key < 'Practitioner0' and scope = 'public'
        and position('https://stoke.exe.xyz/fhir/StructureDefinition/profile-destination' in body) > 0;
  `).simple();

  // 5. Narrow guard_evidence trigger to authority scope only.
  await tx.unsafe(`
    drop trigger if exists guard_evidence on public.resource;
    create trigger guard_evidence after insert or update on public.resource
      for each row when (new.scope='authority')
      execute function public.advance_decision_guard();
  `).simple();
}

export async function upgradeMeetings(tx: TransactionSQL, install = false, skipPerf = false) {
  await tx`set local row_security=off`;
  if (install) {
    await tx.unsafe(`set local lock_timeout = '${DEFAULT_LOCK_TIMEOUT_MS}ms'`);
    await tx`lock table write_gate in share mode`;
  }
  const [state] = await tx`select active,building,definition from index_state join index_build on slot=active
    ${install ? tx`for update` : tx``}`;
  if (state?.building) throw Error("An index build is already running");
  if (
    generation !== meetingsGeneration ||
    ![...preMeetingGenerations, generation].includes(state?.definition)
  ) {
    throw Error("Unknown generation transition for Meetings. Use a full rebuild.");
  }
  const source = state.definition as string;
  if (source === generation) {
    return {
      source,
      target: generation,
      changed: false,
      reprojected: {
        Location: 0,
        Media: 0,
        Organization: 0,
        OrganizationAffiliation: 0,
        Questionnaire: 0,
        Appointment: 0,
        Communication: 0,
        Basic: 0,
      },
      prunedAppointmentListings: 0,
    };
  }

  const countKind = async (kind: string) => {
    const [row] = await tx`select count(*)::int as n from index_head
      where slot=${state.active} and key>${kind + "/"} and key<${kind + "0"}`;
    return Number(row.n);
  };

  const from19 = source === defaultGeneration19;
  const fullKinds = from19
    ? (["OrganizationAffiliation"] as const)
    : (["Location", "Media", "Organization", "OrganizationAffiliation"] as const);
  const fullCounts: Record<string, number> = {
    Location: 0,
    Media: 0,
    Organization: 0,
    OrganizationAffiliation: 0,
  };
  for (const kind of fullKinds) fullCounts[kind] = await countKind(kind);

  // Generation 20 adds Questionnaire.meeting and Questionnaire.poll-subject.
  const questionnaireKeys = (
    await tx`select h.key from index_head h join revision v using(key,version)
      where h.slot=${state.active} and h.key>'Questionnaire/' and h.key<'Questionnaire0'
        and v.key>'Questionnaire/' and v.key<'Questionnaire0' and v.body is not null
        and (strpos(v.body,'meeting')>0 or strpos(v.body,chr(92)||'u')>0)`
  ).map((r: any) => r.key as string);

  // If upgrading directly from gen 15/16/17, include the gen 15->18 collection/structured/track-event projections.
  const pageKeys = new Set<string>();
  const responseKeys: string[] = [];
  let legacySubmissions = 0;
  const fullBasic = source === preCollectionGeneration;
  if (!from19 && source !== defaultGeneration18) {
    const candidates = await tx`select h.key from index_head h join revision v using(key,version)
      where h.slot=${state.active} and h.key>'Composition/' and h.key<'Composition0'
        and v.key>'Composition/' and v.key<'Composition0'
        and (strpos(v.body,'track-event')>0 or strpos(v.body,chr(92)||'u')>0
          or (${source !== preTrackEventGeneration}::boolean and strpos(v.body,'structured-questionnaire')>0))`;
    for (const r of candidates) pageKeys.add(r.key as string);
    if (source === preCollectionGeneration) {
      const url = collectionReferenceUrl;
      await tx`declare meetings_collection_candidates no scroll cursor for
        select h.key, v.body from index_head h join revision v using(key,version)
        where h.slot=${state.active} and h.key>'QuestionnaireResponse/' and h.key<'QuestionnaireResponse0'
          and v.key>'QuestionnaireResponse/' and v.key<'QuestionnaireResponse0'
          and (strpos(v.body,'form-collection')>0 or strpos(v.body,'page-form-submission')>0
            or strpos(v.body,chr(92)||'u')>0)`;
      for (;;) {
        const batch = await tx`fetch forward 256 from meetings_collection_candidates`;
        if (!batch.length) break;
        for (const { key, body } of batch) {
          const r = parseRevision(body);
          if (r.extension?.some((e: any) => e.url === url)) responseKeys.push(key);
          if (isPageSubmission(r) && !responseCollection(r)) legacySubmissions++;
        }
      }
      await tx`close meetings_collection_candidates`;
      const pages = await tx`select h.key,v.body from index_head h join revision v using(key,version)
        where h.slot=${state.active} and h.key>'Composition/' and h.key<'Composition0'
          and v.key>'Composition/' and v.key<'Composition0' and (v.body like '%page-form%' or strpos(v.body,chr(92)||'u')>0)`;
      for (const p of pages) {
        if (formPlacements(parseRevision(p.body)).size) pageKeys.add(p.key as string);
      }
    }
  }

  // Prefilter large kinds whose existing gen-18 rows rarely contain gen-19 fields.
  // Always include JSON Unicode escapes (\u) so the cheap substring scan cannot miss them.
  const apptKeys = from19
    ? []
    : (
        await tx`select h.key from index_head h join revision v using(key,version)
          where h.slot=${state.active} and h.key>'Appointment/' and h.key<'Appointment0'
            and v.key>'Appointment/' and v.key<'Appointment0' and v.body is not null
            and (strpos(v.body,'appointmentType')>0 or strpos(v.body,'serviceCategory')>0
              or strpos(v.body,'supportingInformation')>0 or strpos(v.body,chr(92)||'u')>0)`
      ).map((r: any) => r.key as string);

  const commKeys = from19
    ? []
    : (
        await tx`select h.key from index_head h join revision v using(key,version)
          where h.slot=${state.active} and h.key>'Communication/' and h.key<'Communication0'
            and v.key>'Communication/' and v.key<'Communication0' and v.body is not null
            and (strpos(v.body,'"about"')>0 or strpos(v.body,chr(92)||'u')>0)`
      ).map((r: any) => r.key as string);

  const basicCount = fullBasic ? await countKind("Basic") : 0;
  const basicKeys = from19 || fullBasic
    ? []
    : (
        await tx`select h.key from index_head h join revision v using(key,version)
          where h.slot=${state.active} and h.key>'Basic/' and h.key<'Basic0'
            and v.key>'Basic/' and v.key<'Basic0' and v.body is not null
            and (strpos(v.body,'meeting-kind')>0 or strpos(v.body,'meeting-period')>0
              or strpos(v.body,chr(92)||'u')>0)`
      ).map((r: any) => r.key as string);

  const plan = {
    source,
    target: generation,
    changed: false,
    reprojected: {
      Location: fullCounts.Location,
      Media: fullCounts.Media,
      Organization: fullCounts.Organization,
      OrganizationAffiliation: fullCounts.OrganizationAffiliation,
      Questionnaire: questionnaireKeys.length,
      Appointment: apptKeys.length,
      Communication: commKeys.length,
      Basic: fullBasic ? basicCount : basicKeys.length,
      ...(!from19 && source !== defaultGeneration18
        ? { Composition: pageKeys.size, QuestionnaireResponse: responseKeys.length }
        : {}),
    },
    ...(!from19 && source !== defaultGeneration18 ? { legacySubmissions } : {}),
    prunedAppointmentListings: 0,
  };
  if (!install) return plan;
  if (legacySubmissions) throw Error("Review " + legacySubmissions + " legacy page submissions before cutover");

  await applyGeneration20SchemaUpgrades(tx);

  // Refresh appointment_rows view & drop legacy sealed column directly from appointment-list.sql.
  const [hasApptListing] = await tx`select to_regclass('public.appointment_listing') is not null as present`;
  let prunedAppointmentListings = 0;
  if (hasApptListing.present) {
    await tx`drop index if exists public.appointment_sealed`;
    const [hasSealed] = await tx`select exists(
      select from pg_attribute where attrelid='public.appointment_listing'::regclass
        and attname='sealed' and not attisdropped
    ) as present`;
    if (hasSealed.present) {
      await tx`drop view if exists public.appointment_rows`;
      await tx`alter table public.appointment_listing drop column sealed`;
    }
    const apptViewAndFn = await sliceSql(
      "../search/appointment-list.sql",
      "create or replace view public.appointment_rows",
      "create constraint trigger appointment_listing_change",
    );
    await tx.unsafe(apptViewAndFn).simple();
    const pruned = await tx`delete from public.appointment_listing
      where slot=${state.active} and not (
        body::jsonb @> '{"extension":[{"url":"https://stoke.exe.xyz/fhir/StructureDefinition/calendar-owner"}]}'
      ) returning key`;
    prunedAppointmentListings = pruned.length;
  }

  const kindsToFullReproject: string[] = fullKinds.filter((k) => fullCounts[k] > 0);
  if (fullBasic && basicCount > 0) kindsToFullReproject.push("Basic");
  if (kindsToFullReproject.length) {
    await reprojectKinds(tx, state.active, kindsToFullReproject);
  }
  for (const [kind, keys] of [
    ["Questionnaire", questionnaireKeys],
    ["Appointment", apptKeys],
    ["Communication", commKeys],
    ["Basic", basicKeys],
    ["Composition", [...pageKeys]],
    ["QuestionnaireResponse", responseKeys],
  ] as const) {
    if (!keys.length) continue;
    await reprojectKinds(
      tx,
      state.active,
      [kind],
      tx`h.key in (select jsonb_array_elements_text(${JSON.stringify(keys)}::text::jsonb))`,
    );
  }

  await tx`update index_build set definition=${generation} where slot=${state.active}`;
  if (!skipPerf) await upgradePerf(tx, true);
  await tx`update index_state set stamp=gen_random_uuid()`;
  return { ...plan, changed: true, prunedAppointmentListings };
}

/**
 * Prepare Gen-20 indexes outside any transaction using `CREATE INDEX CONCURRENTLY`
 * and `DROP INDEX CONCURRENTLY` (including zero-downtime build-swap-drop for
 * slimmed slot-leading partial `exact_term` and unified `indexed_term_pkey`),
 * so online clusters never take long-held `SHARE` or `ACCESS EXCLUSIVE` locks
 * during index rebuilds and never resurrect redundant `owner_terms`.
 */
export async function upgradeMeetingsIndexesOnline(db: SQL, opts: LockRetryOptions = {}) {
  const [hasDelta] = await db`select to_regclass('public.task_count_delta') is not null as present`;
  if (hasDelta?.present) {
    await createIndexConcurrently(
      db,
      {
        name: "task_count_delta_slot_scope",
        createSql: `create index concurrently if not exists task_count_delta_slot_scope
          on public.task_count_delta (slot, scope)`,
      },
      opts,
    );
  }
  const [hasIndexedTerm] = await db`select to_regclass('public.indexed_term') is not null as present`;
  if (hasIndexedTerm?.present) {
    // Ensure unified PK (slot, key, code, ordinal) is in place before dropping redundant owner_terms.
    const [pkDef] = await db`select pg_get_indexdef(to_regclass('public.indexed_term_pkey')) as def`;
    if (pkDef?.def && !pkDef.def.includes("(slot, key, code, ordinal)")) {
      await createIndexConcurrently(
        db,
        {
          name: "indexed_term_pkey_slim",
          createSql: `create unique index concurrently if not exists indexed_term_pkey_slim
            on public.indexed_term (slot, key, code, ordinal)`,
        },
        opts,
      );
      await withLockTimeoutRetry(
        db,
        async (tx) => {
          await tx`set local row_security=off`;
          await tx`alter table public.indexed_term drop constraint if exists indexed_term_pkey`;
          await tx`alter table public.indexed_term add constraint indexed_term_pkey primary key using index indexed_term_pkey_slim`;
        },
        opts,
      );
    }
    await dropIndexConcurrently(db, "owner_terms", opts);
    await createIndexConcurrently(
      db,
      {
        name: "exact_term",
        createSql: `create index concurrently if not exists exact_term
          on public.indexed_term (slot, code, folded_digest, (split_part(key, '/', 1)))
          where folded_digest is not null`,
        matches: (def) =>
          def.includes("(slot,") &&
          def.includes("WHERE (folded_digest IS NOT NULL)") &&
          def.includes("split_part(key"),
      },
      opts,
    );
    await createIndexConcurrently(
      db,
      {
        name: "answer_term",
        createSql: `create index concurrently if not exists answer_term
          on public.indexed_term (slot, code, folded_digest, scope) where scope like 'answer-%'`,
      },
      opts,
    );
  }
  await createIndexConcurrently(
    db,
    {
      name: "practitioner_profile_redirect",
      createSql: `create index concurrently if not exists practitioner_profile_redirect
        on public.revision (key, version)
        where key >= 'Practitioner/' and key < 'Practitioner0' and scope = 'public'
          and position('https://stoke.exe.xyz/fhir/StructureDefinition/profile-destination' in body) > 0`,
    },
    opts,
  );
  await dropIndexConcurrently(db, "appointment_sealed", opts);
}

/**
 * Online-hardened Gen 15..19 -> 20 transition: builds/replaces heavy indexes
 * concurrently outside any transaction, applies schema & reprojection changes
 * with `lock_timeout` retry protection, then completes with `upgradePerfOnline`.
 */
export async function upgradeMeetingsOnline(db: SQL, opts: OnlinePerfUpgradeOptions = {}) {
  const dry = await db.begin("isolation level repeatable read read only", (tx) => upgradeMeetings(tx, false));
  if (dry.source === generation) return dry;
  await upgradeMeetingsIndexesOnline(db, opts);
  const applied = await withLockTimeoutRetry(db, (tx) => upgradeMeetings(tx, true, true), opts);
  await upgradePerfOnline(db, opts);
  return applied;
}
