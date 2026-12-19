import type { SQL, TransactionSQL } from "bun";
import { createHash } from "node:crypto";
import { scheduleOn } from "../../connectathon/schedule";
import { CS_MEETING_MATERIAL, MEETING_BASIC_CODE } from "../../meetings/model";
import { CS_KIND } from "../../model";
import {
  collectionOf,
  documentCollectionSystem,
  effectiveStatus,
  isSharedDocument,
  type Collection,
} from "../../forms/collection";
import { EXT_PAGE, pageTypeOf } from "../../wiki/model";
import { SearchError } from "../query";
import { scopedRead, type AccessSource } from "../store";
import { parseRevision } from "../wire";

export const formsDirectoryOperation =
  /^(?:Composition\/\$structured-pages|Basic\/\$form-collections|Basic\/\$meeting-counts)$/;

const VALID_ID = /^(?!\.{1,2}$)[A-Za-z0-9.-]{1,64}$/;
const VALID_TEMPLATES = new Set(["collections", "all", "only"]);

export interface StructuredPageRow {
  id: string;
  title: string;
  space?: string;
  template?: string;
  date?: string;
}

export interface StructuredPagesResponse {
  pages: StructuredPageRow[];
  forms: Array<{
    resourceType: "Questionnaire";
    id: string;
    url?: string;
    title?: string;
    name?: string;
  }>;
  wikiTemplates: Record<string, string>;
}

export interface FormCollectionDirectoryRow extends Omit<Collection, "status"> {
  canonical: string;
  status: ReturnType<typeof effectiveStatus>;
  homeTitle: string;
  space: string;
  count: number;
  documentArchive?: boolean;
  historyPage?: boolean;
  event?: string;
  eventTitle?: string;
  singleDocument?: string;
}

export interface FormCollectionsResponse {
  collections?: FormCollectionDirectoryRow[];
  forms?: any[];
}

export interface MeetingCountsResponse {
  counts: Record<string, { sessions: number; slides: number; videos: number }>;
}

function refId(value: string | undefined, kind: string): string | undefined {
  if (!value) return undefined;
  const prefix = kind + "/";
  if (!value.startsWith(prefix)) return undefined;
  const id = value.slice(prefix.length).split("/")[0];
  return VALID_ID.test(id) ? id : undefined;
}

function normalizeQuestionnaireRef(value: string, basePrefix: string): string {
  const trimmed = basePrefix && value.startsWith(basePrefix) ? value.slice(basePrefix.length) : value;
  return trimmed.split("/_history/")[0];
}

function isArchivedCategory(c: any): boolean {
  return Array.isArray(c?.category) && c.category.some((cc: any) =>
    Array.isArray(cc?.coding) && cc.coding.some((x: any) => x?.code === "archived"),
  );
}

function isDocumentCollection(raw: any): boolean {
  return !!raw?.identifier?.some((i: any) => i?.system === documentCollectionSystem && i?.value);
}

function isPageHistory(raw: any, c: Collection): boolean {
  return isDocumentCollection(raw) && raw?.subject?.reference === "Composition/" + c.home;
}

function slimQuestionnaire(q: any) {
  const out: Record<string, unknown> = { resourceType: "Questionnaire", id: q.id };
  if (q.meta) {
    const meta: Record<string, unknown> = {};
    if (q.meta.lastUpdated) meta.lastUpdated = q.meta.lastUpdated;
    if (q.meta.versionId) meta.versionId = q.meta.versionId;
    if (Object.keys(meta).length) out.meta = meta;
  }
  for (const field of ["url", "identifier", "name", "title", "publisher", "extension", "status", "version", "useContext", "date"] as const) {
    if (q[field] !== undefined) out[field] = q[field];
  }
  return out;
}

async function loadCompositionHeaders(
  tx: TransactionSQL,
  keys: string[],
  useHeaders: boolean,
): Promise<Map<string, any>> {
  const result = new Map<string, any>();
  if (!keys.length) return result;
  if (useHeaders) {
    const rows = await tx`
      select r.key, h.body
      from resource r
      join composition_header h on h.key = r.key and h.version = r.current_version
      where r.key = any(${tx.array(keys)}::text[]) and r.kind = 'Composition' and not r.deleted
    `;
    for (const row of rows as Array<{ key: string; body: string | null }>) {
      if (row.body) result.set(row.key, parseRevision(row.body));
    }
    const missing = keys.filter((k) => !result.has(k));
    if (missing.length) {
      const fallback = await tx`
        select r.key, v.body
        from resource r
        join revision v on v.key = r.key and v.version = r.current_version
        where r.key = any(${tx.array(missing)}::text[]) and r.kind = 'Composition' and not r.deleted
      `;
      for (const row of fallback as Array<{ key: string; body: string | null }>) {
        if (row.body) result.set(row.key, parseRevision(row.body));
      }
    }
  } else {
    const rows = await tx`
      select r.key, v.body
      from resource r
      join revision v on v.key = r.key and v.version = r.current_version
      where r.key = any(${tx.array(keys)}::text[]) and r.kind = 'Composition' and not r.deleted
    `;
    for (const row of rows as Array<{ key: string; body: string | null }>) {
      if (row.body) result.set(row.key, parseRevision(row.body));
    }
  }
  return result;
}

async function structuredPagesInTx(
  tx: TransactionSQL,
  useHeaders: boolean,
  basePrefix: string,
): Promise<StructuredPagesResponse> {
  // Drive from the tiny structured-questionnaire term set (~980 rows) via
  // structured_pages_term partial index and read lean composition_header rows
  // instead of decompressing full revision bodies or contained #page-answers.
  const rows = useHeaders
    ? await tx`
        select distinct on (r.key)
          r.key,
          r.current_version as version,
          sq.value as sq_value,
          h.body as header_body
        from term sq
        join resource r on r.key = sq.key and r.kind = 'Composition' and not r.deleted
        left join composition_header h on h.key = r.key and h.version = r.current_version
        where sq.code = 'structured-questionnaire'
          and sq.key >= 'Composition/' and sq.key < 'Composition0'
        order by r.key, sq.ordinal
      `
    : await tx`
        select distinct on (r.key)
          r.key,
          r.current_version as version,
          sq.value as sq_value,
          v.body as header_body
        from term sq
        join resource r on r.key = sq.key and r.kind = 'Composition' and not r.deleted
        join revision v on v.key = r.key and v.version = r.current_version
        where sq.code = 'structured-questionnaire'
          and sq.key >= 'Composition/' and sq.key < 'Composition0'
        order by r.key, sq.ordinal
      `;

  const missingHeaderKeys: string[] = [];
  for (const row of rows as Array<{ key: string; header_body: string | null }>) {
    if (!row.header_body) missingHeaderKeys.push(row.key);
  }
  const fallbackBodies = new Map<string, string>();
  if (missingHeaderKeys.length) {
    const revRows = await tx`
      select r.key, v.body
      from resource r
      join revision v on v.key = r.key and v.version = r.current_version
      where r.key = any(${tx.array(missingHeaderKeys)}::text[]) and r.kind = 'Composition' and not r.deleted
    `;
    for (const r of revRows as Array<{ key: string; body: string | null }>) {
      if (r.body) fallbackBodies.set(r.key, r.body);
    }
  }

  const pages: StructuredPageRow[] = [];
  const questionnaireKeys = new Set<string>();
  const containedSchemaPageKeys: string[] = [];

  for (const row of rows as Array<{ key: string; sq_value: string; header_body: string | null }>) {
    const raw = row.header_body ?? fallbackBodies.get(row.key);
    if (!raw) continue;
    const c = parseRevision(raw);
    if (c.status !== "final" && c.status !== "amended") continue;

    const normalized = normalizeQuestionnaireRef(row.sq_value, basePrefix);
    if (normalized.startsWith("Questionnaire/")) {
      questionnaireKeys.add(normalized);
    }

    if (pageTypeOf(c) !== "wiki-page" || isArchivedCategory(c)) continue;

    const attester = Array.isArray(c.attester) ? c.attester.find((a: any) => a?.mode === "official") : undefined;
    const date = (attester?.time || c.date)?.slice(0, 10);
    const space = refId(c.subject?.reference, "Group");

    let template: string | undefined;
    if (normalized === "#page-schema") {
      containedSchemaPageKeys.push(row.key);
    } else if (normalized.startsWith("Questionnaire/")) {
      template = normalized.slice("Questionnaire/".length);
    } else if (normalized) {
      template = normalized;
    }

    pages.push({
      id: c.id,
      title: c.title ?? "",
      ...(space ? { space } : {}),
      ...(template ? { template } : {}),
      ...(date ? { date } : {}),
    });
  }

  // Only fetch full revision bodies for pages whose schema is contained (#page-schema),
  // so we can resolve their EXT_PAGE.fromTemplate -> wiki:<id> template reference.
  const wikiTemplateIds = new Set<string>();
  if (containedSchemaPageKeys.length) {
    const byId = new Map(pages.map((p) => ["Composition/" + p.id, p]));
    const revRows = await tx`
      select r.key, v.body
      from resource r
      join revision v on v.key = r.key and v.version = r.current_version
      where r.key = any(${tx.array(containedSchemaPageKeys)}::text[]) and r.kind = 'Composition' and not r.deleted
    `;
    for (const r of revRows as Array<{ key: string; body: string | null }>) {
      if (!r.body) continue;
      const full = parseRevision(r.body);
      const fromTemplate = (full.extension || []).find((e: any) => e?.url === EXT_PAGE.fromTemplate)?.valueUri;
      const tid = typeof fromTemplate === "string" ? refId(fromTemplate, "Composition") : undefined;
      if (tid) {
        const page = byId.get(r.key);
        if (page) page.template = "wiki:" + tid;
        wikiTemplateIds.add(tid);
      }
    }
  }

  const wikiTemplates: Record<string, string> = {};
  if (wikiTemplateIds.size) {
    const wikiKeys = [...wikiTemplateIds].map((id) => "Composition/" + id);
    const loaded = await loadCompositionHeaders(tx, wikiKeys, useHeaders);
    for (const [key, comp] of loaded) {
      if (comp?.id && comp.title) wikiTemplates[comp.id] = comp.title;
    }
  }

  const forms: StructuredPagesResponse["forms"] = [];
  if (questionnaireKeys.size) {
    const qKeys = [...questionnaireKeys].sort();
    const qRows = await tx`
      select r.key, v.body
      from resource r
      join revision v on v.key = r.key and v.version = r.current_version
      where r.key = any(${tx.array(qKeys)}::text[]) and r.kind = 'Questionnaire' and not r.deleted
      order by r.key
    `;
    for (const r of qRows as Array<{ key: string; body: string | null }>) {
      if (!r.body) continue;
      const q = parseRevision(r.body);
      forms.push({
        resourceType: "Questionnaire",
        id: q.id,
        ...(q.url !== undefined ? { url: q.url } : {}),
        ...(q.title !== undefined ? { title: q.title } : {}),
        ...(q.name !== undefined ? { name: q.name } : {}),
      });
    }
  }

  return { pages, forms, wikiTemplates };
}

async function formCollectionsInTx(
  tx: TransactionSQL,
  useHeaders: boolean,
  home: string | undefined,
  templates: "collections" | "all" | "only" | undefined,
): Promise<FormCollectionsResponse> {
  let collections: FormCollectionDirectoryRow[] | undefined;

  if (templates !== "only") {
    const homeRef = home ? "Composition/" + home : undefined;
    const basicRows = homeRef
      ? await tx`
          select r.key, v.body
          from resource r
          join revision v on v.key = r.key and v.version = r.current_version
          where r.kind = 'Basic'
            and not r.deleted
            and exists (
              select from term t
              where t.key = r.key
                and t.key > 'Basic/' and t.key < 'Basic0'
                and t.code = 'code'
                and t.folded_digest = md5('form-collection')::uuid
                and t.value = 'form-collection'
            )
            and exists (
              select from term h
              where h.key = r.key
                and h.key > 'Basic/' and h.key < 'Basic0'
                and h.code = 'collection-home'
                and h.folded_digest = md5(lower(${homeRef}))::uuid
                and h.value = ${homeRef}
            )
          order by r.key
        `
      : await tx`
          select r.key, v.body
          from resource r
          join revision v on v.key = r.key and v.version = r.current_version
          where r.kind = 'Basic'
            and not r.deleted
            and exists (
              select from term t
              where t.key = r.key
                and t.key > 'Basic/' and t.key < 'Basic0'
                and t.code = 'code'
                and t.folded_digest = md5('form-collection')::uuid
                and t.value = 'form-collection'
            )
          order by r.key
        `;

    const parsed: Array<{
      c: Collection;
      documentArchive: boolean;
      historyPage: boolean;
      event?: string;
    }> = [];
    const compKeys = new Set<string>();
    const collectionRefs: string[] = [];

    for (const row of basicRows as Array<{ key: string; body: string | null }>) {
      if (!row.body) continue;
      const raw = parseRevision(row.body);
      const c = collectionOf(raw);
      if (!c) continue;
      const schedule = scheduleOn(raw);
      parsed.push({
        c,
        documentArchive: isDocumentCollection(raw),
        historyPage: isPageHistory(raw, c),
        event: schedule?.event,
      });
      compKeys.add("Composition/" + c.home);
      if (schedule?.event) compKeys.add("Composition/" + schedule.event);
      collectionRefs.push("Basic/" + c.id);
    }

    // Batch-load home and event Composition headers in the same RLS snapshot.
    const comps = await loadCompositionHeaders(tx, [...compKeys], useHeaders);

    // Count visible QuestionnaireResponses per collection in SQL under engine_reader RLS!
    // Private answer-* responses are strictly filtered by PostgreSQL RLS on term & resource.
    const counts = new Map<string, { completed: number; open: number; singleDoc?: string }>();
    if (collectionRefs.length) {
      const countRows = await tx`
        select
          t.value as collection_ref,
          count(*) filter (where st.value in ('completed', 'amended'))::int as completed_count,
          count(*) filter (where st.value = 'in-progress')::int as open_count,
          case
            when count(*) filter (where st.value = 'in-progress') = 1
            then min(split_part(t.key, '/', 2)) filter (where st.value = 'in-progress')
          end as single_doc
        from term t
        join resource r on r.key = t.key and r.kind = 'QuestionnaireResponse' and not r.deleted
        join term st on st.key = t.key and st.code = 'status'
        where t.code = 'collection'
          and t.value = any(${tx.array(collectionRefs)}::text[])
          and t.key >= 'QuestionnaireResponse/' and t.key < 'QuestionnaireResponse0'
        group by t.value
      `;
      for (const r of countRows as Array<{
        collection_ref: string;
        completed_count: number;
        open_count: number;
        single_doc: string | null;
      }>) {
        counts.set(r.collection_ref, {
          completed: Number(r.completed_count ?? 0),
          open: Number(r.open_count ?? 0),
          singleDoc: r.single_doc || undefined,
        });
      }
    }

    collections = parsed.map(({ c, documentArchive, historyPage, event }) => {
      const homeComp = comps.get("Composition/" + c.home);
      const eventComp = event ? comps.get("Composition/" + event) : undefined;
      const stats = counts.get("Basic/" + c.id);
      const shared = isSharedDocument(c);
      return {
        ...c,
        canonical: c.questionnaire,
        status: effectiveStatus(c),
        homeTitle: homeComp?.title || "Home unavailable",
        space: refId(homeComp?.subject?.reference, "Group") || "",
        count: (shared ? stats?.open : stats?.completed) ?? 0,
        singleDocument:
          shared && c.submit === "disabled" && stats?.open === 1 && stats.singleDoc
            ? stats.singleDoc
            : undefined,
        documentArchive,
        historyPage,
        ...(event ? { event } : {}),
        ...(eventComp?.title ? { eventTitle: eventComp.title } : {}),
      };
    });
  }

  let forms: any[] | undefined;
  if (templates === "collections") {
    const urls = [...new Set((collections ?? []).map((c) => c.canonical.split("|")[0]).filter(Boolean))];
    if (urls.length) {
      const digests = urls.map((u) => createHash("md5").update(u.toLowerCase()).digest("hex"));
      const qRows = await tx`
        select r.key, v.body
        from resource r
        join revision v on v.key = r.key and v.version = r.current_version
        where r.kind = 'Questionnaire'
          and not r.deleted
          and exists (
            select from term t
            where t.key = r.key
              and t.key > 'Questionnaire/' and t.key < 'Questionnaire0'
              and t.code = 'url'
              and t.folded_digest = any(${tx.array(digests)}::uuid[])
              and t.value = any(${tx.array(urls)}::text[])
          )
        order by r.key
      `;
      forms = (qRows as Array<{ body: string | null }>)
        .filter((r) => r.body)
        .map((r) => slimQuestionnaire(parseRevision(r.body!)));
    } else {
      forms = [];
    }
  } else if (templates === "all" || templates === "only") {
    const qRows = await tx`
      select r.key, v.body
      from resource r
      join revision v on v.key = r.key and v.version = r.current_version
      where r.kind = 'Questionnaire' and not r.deleted
      order by r.key
    `;
    forms = (qRows as Array<{ body: string | null }>)
      .filter((r) => r.body)
      .map((r) => slimQuestionnaire(parseRevision(r.body!)));
  }

  return {
    ...(collections !== undefined ? { collections } : {}),
    ...(forms !== undefined ? { forms } : {}),
  };
}

async function meetingCountsInTx(
  tx: TransactionSQL,
  requestedIds: string[] | undefined,
): Promise<MeetingCountsResponse> {
  let meetingIds: string[];
  if (requestedIds?.length) {
    meetingIds = requestedIds;
  } else {
    const meetingRows = await tx`
      select r.key
      from resource r
      where r.kind = 'Basic'
        and not r.deleted
        and exists (
          select from term t
          where t.key = r.key
            and t.key > 'Basic/' and t.key < 'Basic0'
            and t.code = 'code'
            and coalesce(t.system, '') = ${CS_KIND}
            and t.folded_digest = md5(lower(${MEETING_BASIC_CODE}))::uuid
            and t.value = ${MEETING_BASIC_CODE}
        )
      order by r.key
    `;
    meetingIds = (meetingRows as Array<{ key: string }>).map((r) => r.key.slice("Basic/".length));
  }

  const counts: Record<string, { sessions: number; slides: number; videos: number }> = {};
  if (!meetingIds.length) return { counts };
  for (const id of meetingIds) counts[id] = { sessions: 0, slides: 0, videos: 0 };

  const refs = meetingIds.map((id) => "Basic/" + id);
  const digests = refs.map((ref) => createHash("md5").update(ref.toLowerCase()).digest("hex"));

  const [sessionRows, docRows] = await Promise.all([
    tx`
      select split_part(t.value, '/', 2) as meeting_id, count(distinct r.key)::int as n
      from term t
      join resource r on r.key = t.key and r.kind = 'Appointment' and not r.deleted
      where t.code = 'supporting-info'
        and t.key >= 'Appointment/' and t.key < 'Appointment0'
        and t.folded_digest = any(${tx.array(digests)}::uuid[])
        and t.value = any(${tx.array(refs)}::text[])
      group by 1
    `,
    tx`
      select
        split_part(t.value, '/', 2) as meeting_id,
        count(distinct r.key) filter (
          where ty.value = 'slide-deck' and coalesce(ty.system, '') = ${CS_MEETING_MATERIAL}
        )::int as slides,
        count(distinct r.key) filter (
          where ty.value = 'video-recording' and coalesce(ty.system, '') = ${CS_MEETING_MATERIAL}
        )::int as videos
      from term t
      join resource r on r.key = t.key and r.kind = 'DocumentReference' and not r.deleted
      join term ty on ty.key = t.key and ty.code = 'type'
      where t.code = 'related'
        and t.key >= 'DocumentReference/' and t.key < 'DocumentReference0'
        and t.folded_digest = any(${tx.array(digests)}::uuid[])
        and t.value = any(${tx.array(refs)}::text[])
      group by 1
    `,
  ]);

  for (const row of sessionRows as Array<{ meeting_id: string; n: number }>) {
    if (counts[row.meeting_id]) counts[row.meeting_id].sessions = Number(row.n ?? 0);
  }
  for (const row of docRows as Array<{ meeting_id: string; slides: number; videos: number }>) {
    if (counts[row.meeting_id]) {
      counts[row.meeting_id].slides = Number(row.slides ?? 0);
      counts[row.meeting_id].videos = Number(row.videos ?? 0);
    }
  }
  return { counts };
}

export async function formsDirectory(
  db: SQL,
  access: AccessSource,
  path: string,
  params: URLSearchParams,
  base: string,
): Promise<StructuredPagesResponse | FormCollectionsResponse | MeetingCountsResponse> {
  const basePrefix = base.replace(/\/$/, "") + "/";

  if (path === "Composition/$structured-pages") {
    if ([...params.keys()].length) throw new SearchError("Expected no parameters");
    return scopedRead(db, access, async (tx, _grant, _stamp, _visibility, indexes) =>
      structuredPagesInTx(tx, indexes.pageHeaders, basePrefix),
    );
  }

  if (path === "Basic/$form-collections") {
    for (const key of params.keys()) {
      if (key !== "home" && key !== "templates") throw new SearchError("Unsupported parameter: " + key);
      if (params.getAll(key).length > 1) throw new SearchError("Duplicate parameter: " + key);
    }
    const home = params.get("home") || undefined;
    if (home !== undefined && !VALID_ID.test(home)) throw new SearchError("Invalid home identifier");
    const templates = (params.get("templates") || undefined) as "collections" | "all" | "only" | undefined;
    if (templates !== undefined && !VALID_TEMPLATES.has(templates)) {
      throw new SearchError("Unsupported templates mode");
    }
    return scopedRead(db, access, async (tx, _grant, _stamp, _visibility, indexes) =>
      formCollectionsInTx(tx, indexes.pageHeaders, home, templates),
    );
  }

  if (path === "Basic/$meeting-counts") {
    for (const key of params.keys()) {
      if (key !== "ids") throw new SearchError("Unsupported parameter: " + key);
      if (params.getAll(key).length > 1) throw new SearchError("Duplicate parameter: " + key);
    }
    const rawIds = params.get("ids");
    let requestedIds: string[] | undefined;
    if (rawIds !== null) {
      const list = rawIds.split(",").filter(Boolean);
      if (!list.length || list.length > 200 || list.some((id) => !VALID_ID.test(id))) {
        throw new SearchError("Invalid meeting ids");
      }
      requestedIds = [...new Set(list)];
    }
    return scopedRead(db, access, async (tx) => meetingCountsInTx(tx, requestedIds));
  }

  throw new SearchError("Unsupported forms directory operation", 404);
}
