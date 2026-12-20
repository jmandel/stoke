// Wiki page operations ($publish, $render, $archive/$restore, $move, $tick, $rename,
// mayWriteDoc, and server-side Yjs seed/persist hooks for WebSocket co-editing).
import { createHash } from "node:crypto";
import { EXT, SYS_SPACE_KEY, TRACKERS_QUERY, joinTrackers } from "../model";
import { EXT_PAGE, compositionToPage, contentOf, draftComposition, draftIdOf, fhirSections, isDraft, isPageResource, markdownToSections, pageTypeOf, publishedFrom, sectionsToMarkdown } from "../wiki/model";
import { applyData, dataOn, docHash, richFieldUrl, structuredSurrounding, structuredToSections, type StructuredData } from "../wiki/structured";
import { keepsAnswers, keepsChanges, merge3, mergeAnswers, mergeCopies } from "../wiki/merge";
import type { StructuredSnapshot } from "../wiki/structuredDoc";
import { archivedAs, archiveRoot } from "../wiki/archive";
import { descendants, transferSummary } from "../wiki/transfer";
import { branchIds, placements, placed, type Placement } from "../wiki/placement";
import { outlineRow, type OutlineRow } from "../wiki/outlineServer";
import { compositionMarkdown } from "../blocks/stamp";
import { renderBlocks } from "../blocks/render";
import { spacesFromGroups, type IO } from "../blocks/resolve";
import { actionsOf, checklistItems, tickInMarkdown } from "../blocks/checklist";
import { PAGE_SIZE, renameRefs } from "../blocks/model";
import { renamePropLabel } from "../blocks/properties";
import { scanAll } from "../scan";
import { depsOf, type ReadCache } from "../readCache";
import { orSearch } from "../orSearch";
import type { NativeEngine } from "../engine/proxy";
import type { Live } from "../live/server";
import type { DocPersist, RoomContent, DocPrincipal, DocSaved } from "../live/server/docs";
import type { agentAuth } from "../agent/server";
import { Denied, type Principal } from "./auth";
import type { FhirStore } from "./fhirStore";
import { refId, type Write, type WritePipeline } from "./writeRules";

const EXPUNGE_BATCH = 500;
const MAX_LINEAGE_LOOKBACK = 20;

const paramOf = (body: any, name: string) =>
  (body?.parameter || []).find((x: any) => x.name === name);

const pageLinksOf = (c: any) =>
  (c?.extension || [])
    .filter((e: any) => e.url === EXT.link)
    .map((e: any) => ({
      type: e.extension?.find((x: any) => x.url === "type")?.valueCode ?? "",
      target: e.extension?.find((x: any) => x.url === "target")?.valueReference?.reference ?? "",
      text: e.extension?.find((x: any) => x.url === "text")?.valueString,
    }));

function editStructuredResource(
  resource: any,
  edit: (md: string) => string | undefined,
): any | undefined {
  const data = dataOn(resource);
  if (!data) return undefined;
  const nextData: StructuredData = structuredClone(data);
  const sur = structuredSurrounding(compositionToPage(resource));
  let changed = false;
  let before = sur.before;
  let after = sur.after;
  const nextBefore = before ? edit(before) : undefined;
  if (nextBefore != null && nextBefore !== before) { before = nextBefore; changed = true; }
  const nextAfter = after ? edit(after) : undefined;
  if (nextAfter != null && nextAfter !== after) { after = nextAfter; changed = true; }
  for (const item of nextData.qr.item ?? []) {
    const isProse = Boolean(item.extension?.some((e: any) => e.url === richFieldUrl));
    if (!isProse) continue;
    const cur = item.answer?.[0]?.valueString;
    if (typeof cur !== "string") continue;
    const next = edit(cur);
    if (next != null && next !== cur) {
      item.answer[0] = { valueString: next };
      changed = true;
    }
  }
  if (!changed) return undefined;
  const { meta: _m, ...rest } = resource;
  const nextSections = fhirSections(structuredToSections(nextData, before, after));
  return applyData({ ...rest, section: nextSections }, nextData);
}

/** Merge an externally saved version into the room's content: answers and the Markdown around the form. */
function mergeStructuredData(
  base: StructuredSnapshot | undefined,
  local: StructuredSnapshot,
  existing: StructuredSnapshot,
  repeats: Record<string, boolean>,
  late = false,
): StructuredSnapshot {
  const data: StructuredData = structuredClone(local.data);
  const answers = (x?: StructuredSnapshot) => new Map<string, any[]>((x?.data.qr.item ?? []).map((i: any) => [i.linkId, i.answer ?? []]));
  const was = answers(base), theirs = answers(existing);
  // Without the common version nobody can say who changed what: keep the room's text, else the saved one.
  // `late`: the saved version is an editor's own newer save, so it wins where both changed the same thing.
  const text = (b: string | undefined, l: string, e: string) =>
    late ? mergeCopies(b ?? "", l, e) : b === undefined ? l || e : merge3(b, l, e);
  for (const item of data.qr.item ?? []) {
    const ext = theirs.get(item.linkId);
    if (!ext) continue;
    const b = base ? was.get(item.linkId) ?? [] : undefined;
    const cur: any[] = item.answer ?? [];
    let next: any[];
    if (item.extension?.some((e: any) => e.url === richFieldUrl)) {
      const str = text(b && (b[0]?.valueString ?? ""), cur[0]?.valueString ?? "", ext[0]?.valueString ?? "");
      next = str ? [{ valueString: str }] : [];
    } else {
      next = late ? mergeAnswers(b ?? [], cur, ext, repeats[item.linkId]) : b ? mergeAnswers(b, ext, cur, repeats[item.linkId]) : cur.length ? cur : ext;
    }
    if (next.length) item.answer = next;
    else delete item.answer;
  }
  return {
    data,
    before: text(base?.before, local.before, existing.before),
    after: text(base?.after, local.after, existing.after),
  };
}

/** What a live room holds, as it hands it over to be saved. */
type RoomSnapshot = Parameters<DocPersist>[1];

/** Whether the snapshot has every change that the saved version `later` made to `base`. */
function hasChangesOf(snap: RoomContent, base: any, later: any): boolean {
  const was = snapshotOf(base), is = snapshotOf(later);
  if (Boolean(is) !== Boolean(snap.structured)) return false;
  if (later.title !== base?.title && snap.title !== later.title) return false;
  if (!is || !snap.structured) {
    const text = (c: any) => (c && !dataOn(c) ? sectionsToMarkdown(compositionToPage(c).sections) : "");
    return keepsChanges(text(base), text(later), sectionsToMarkdown(markdownToSections(snap.markdown)));
  }
  const answers = (x?: StructuredData) => new Map<string, any[]>((x?.qr.item ?? []).map((i: any) => [i.linkId, i.answer ?? []]));
  const b = answers(was?.data), now = answers(snap.structured);
  return keepsChanges(was?.before ?? "", is.before, snap.before ?? "") &&
    keepsChanges(was?.after ?? "", is.after, snap.after ?? "") &&
    (is.data.qr.item ?? []).every((i: any) => {
      const prior = b.get(i.linkId) ?? [], saved = i.answer ?? [], cur = now.get(i.linkId) ?? [];
      return i.extension?.some((e: any) => e.url === richFieldUrl)
        ? keepsChanges(prior[0]?.valueString ?? "", saved[0]?.valueString ?? "", cur[0]?.valueString ?? "")
        : keepsAnswers(prior, saved, cur);
    });
}

const lineageOf = (c: any): string | undefined =>
  c?.extension?.find((e: any) => e.url === EXT_PAGE.lineage)?.valueString;

const snapshotOf = (c: any): StructuredSnapshot | undefined => {
  const data = c && dataOn(c);
  return data && { data, ...structuredSurrounding(compositionToPage(c)) };
};

function editSections(sections: any[], edit: (md: string) => string | undefined): any[] | undefined {
  for (let i = 0; i < sections.length; i++) {
    const s = sections[i];
    const md = (s.extension || []).find((e: any) => e.url === EXT_PAGE.markdown)?.valueMarkdown;
    const next = md != null ? edit(md) : undefined;
    if (next != null && next !== md) {
      const copy = structuredClone(sections);
      copy[i].extension = copy[i].extension.map((e: any) =>
        e.url === EXT_PAGE.markdown ? { ...e, valueMarkdown: next } : e,
      );
      return copy;
    }
    if (s.section) {
      const sub = editSections(s.section, edit);
      if (sub) {
        const copy = structuredClone(sections);
        copy[i].section = sub;
        return copy;
      }
    }
  }
}

function editAllSections(sections: any[], edit: (md: string) => string): any[] {
  return sections.map((s) => ({
    ...s,
    ...(s.extension
      ? {
          extension: s.extension.map((e: any) =>
            e.url === EXT_PAGE.markdown ? { ...e, valueMarkdown: edit(e.valueMarkdown ?? "") } : e,
          ),
        }
      : {}),
    ...(s.section ? { section: editAllSections(s.section, edit) } : {}),
  }));
}

export interface WikiOpsDeps {
  store: FhirStore;
  native?: NativeEngine;
  cache: ReadCache;
  cacheOn: boolean;
  read: (path: string) => Promise<any>;
  readCached: (path: string, fresh?: boolean) => Promise<any>;
  outlineJson: (spaceId: string) => Promise<string>;
  stampPage: (r: any, prior: any) => Promise<any>;
  sign: (value: string) => string;
  publicBase: () => string;
  fhirResponse: (body: any, status: number, headers?: Headers) => Response;
  getPipeline: () => WritePipeline;
  getAgents: () => ReturnType<typeof agentAuth>;
  getLive: () => Live;
}

export function createWikiOps(d: WikiOpsDeps) {
  // Serialize changes to tree edges across the proxy.
  let treeTail = Promise.resolve();
  function inTree<T>(fn: () => Promise<T>): Promise<T> {
    const next = treeTail.then(fn);
    treeTail = next.then(() => {}, () => {});
    return next;
  }

  async function readAll(path: string): Promise<any[]> {
    const out: any[] = [];
    let b = await d.read(path);
    for (let pages = 0; b && pages < 200; pages++) {
      for (const e of b.entry || []) if (e.search?.mode !== "include" && e.resource) out.push(e.resource);
      const next = b.link?.find((l: any) => l.relation === "next")?.url;
      b = next ? await d.read(next.replace(/^.*?\/fhir\/?/, "")) : undefined;
    }
    return out;
  }

  async function pruneDraftHistory(draft: any) {
    if (!d.store.expunge) return;
    const publishedDraftVersion = Number(draft.meta?.versionId);
    if (!Number.isInteger(publishedDraftVersion) || publishedDraftVersion <= 1) return;
    const t0 = performance.now();
    let total = 0;
    try {
      for (let round = 0; round < 1000; round++) {
        const r = await d.store.expunge(`Composition/${draft.id}/$expunge`, {
          resourceType: "Parameters",
          parameter: [
            { name: "expungePreviousVersions", valueBoolean: true },
            { name: "limit", valueInteger: EXPUNGE_BATCH },
            { name: "beforeVersion", valueInteger: publishedDraftVersion },
          ],
        });
        const out: any = await r.json().catch(() => undefined);
        if (!r.ok) {
          console.error(
            `publish: expunging the history of Composition/${draft.id} failed after ${total}: HTTP ${r.status} ${JSON.stringify(out?.issue?.[0]?.diagnostics ?? "").slice(0, 200)}`,
          );
          break;
        }
        const n = Number(out?.parameter?.find((x: any) => x.name === "count")?.valueInteger ?? 0);
        total += n;
        if (n < EXPUNGE_BATCH) break;
      }
      d.cache.wroteResources([{ type: "Composition", id: draft.id, before: draft, after: draft }]);
      console.log(`publish: expunged ${total} earlier versions of Composition/${draft.id} in ${Math.round(performance.now() - t0)} ms`);
    } catch (e) {
      console.error(`publish: expunging the history of Composition/${draft.id} failed after ${total}: ${(e as Error)?.message}`);
    }
  }

  async function publish(pageId: string, ifMatch: string | undefined, p: Principal, headers: Headers): Promise<Response> {
    if (!p.practitioner) {
      throw new Denied(401, "Choose an account (X-Stoke-Acting-As: <Practitioner id>) before publishing", "login");
    }
    const page = await d.read(`Composition/${pageId}`);
    if (!page || !isPageResource(page) || isDraft(page)) {
      throw new Denied(404, `Composition/${pageId} is not a wiki page`, "not-found");
    }
    const expected = headers.get("X-Stoke-Page-Version");
    if (expected && expected !== page.meta?.versionId) {
      throw new Denied(409, "The published page changed. Review the latest version before publishing.", "conflict");
    }
    let summary: string;
    try {
      summary = decodeURIComponent(headers.get("X-Stoke-Change-Summary") ?? "").trim();
    } catch {
      throw new Denied(400, "Invalid change summary encoding", "invalid");
    }
    if (summary.length > 240) throw new Denied(422, "Change summary exceeds 240 characters", "invalid");
    if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(summary)) {
      throw new Denied(400, "Change summary contains invalid control characters", "invalid");
    }
    const draft = await d.read(`Composition/${draftIdOf(pageId)}`);
    const draftOfRef = (draft?.extension || []).find((e: any) => e.url === EXT_PAGE.draftOf)?.valueReference?.reference;
    if (!draft || !isDraft(draft) || draftOfRef !== `Composition/${pageId}`) {
      throw new Denied(409, `Composition/${pageId} has no draft to publish (write Composition/${draftIdOf(pageId)} first)`, "conflict");
    }
    const v = ifMatch?.match(/^W\/"(.*)"$/)?.[1] ?? ifMatch;
    if (v && v !== draft.meta?.versionId) {
      throw new Denied(409, `The draft has changed: version ${draft.meta?.versionId} is current, not ${v}`, "conflict");
    }
    const since = new Date(page.meta?.lastUpdated ?? 0).toISOString();
    const provs = d.native
      ? []
      : await readAll(`Provenance?target=Composition/${draft.id}&recorded=gt${encodeURIComponent(since)}&_elements=agent&_count=1000`);
    const contributors = [
      ...new Set(provs.flatMap((r: any) => (r.agent || []).map((a: any) => refId(a.who?.reference, "Practitioner"))).filter(Boolean)),
    ] as string[];
    const res = await d.getPipeline().send(
      [
        {
          method: "PUT",
          type: "Composition",
          id: pageId,
          resource: publishedFrom(page, draft, p.practitioner, undefined, summary),
          ifMatch: `W/"${page.meta.versionId}"`,
          publishing: { contributors, draft: `Composition/${draft.id}/_history/${draft.meta.versionId}` },
        },
      ],
      p,
      true,
    );
    if (res.ok) {
      d.getLive().docs.published(`Composition/${draft.id}`);
      // Native PG revisions are strictly append-only (required for incremental archive advance()); only prune on legacy HAPI.
      if (!d.native && process.env.STOKE_KEEP_DRAFT_HISTORY !== "1") void pruneDraftHistory(draft);
    }
    return res;
  }

  const renderIO: IO = {
    async union(branches, sort, count) {
      if (d.native) {
        const params = new URLSearchParams();
        for (const b of branches) params.append("branch", b);
        params.set("_sort", sort);
        params.set("_count", String(count));
        const r = await d.store.fetch("Task/$or?" + params.toString(), { headers: { accept: "application/fhir+json" } });
        if (!r.ok) throw new Error(`Task/$or: HTTP ${r.status}`);
        return r.json();
      }
      return (await orSearch(renderIO, branches, sort, count, 0)).bundle;
    },
    async get(path: string) {
      const deps = d.cacheOn ? depsOf(path) : undefined;
      const load = async () => {
        const r = await d.store.fetch(path, { headers: { accept: "application/fhir+json", "cache-control": "no-cache" } });
        return { status: r.status, headers: [] as [string, string][], body: await r.text() };
      };
      const v = deps ? (await d.cache.get(`internal\n${path}`, deps, load)).value : await load();
      if (v.status >= 400) throw new Error(`${path}: HTTP ${v.status}`);
      return JSON.parse(v.body ?? "null");
    },
  };

  async function renderPage(pageId: string, draft: boolean, p: Principal): Promise<Response> {
    const scoped = d.native?.service && d.native.pageReads(d.native.service, p.agent ? undefined : p.practitioner);
    const io = scoped?.io ?? renderIO;
    const catalog = scoped?.all ?? renderIO.get;
    const c = await io.get(`Composition/${draft ? draftIdOf(pageId) : pageId}`).catch(() => undefined);
    if (!c || !isPageResource(c)) {
      throw new Denied(404, `Composition/${pageId}${draft ? " has no draft" : " is not a wiki page"}`, "not-found");
    }
    const [groups, practs, trackers] = await Promise.all([
      catalog(`Group?identifier=${encodeURIComponent(SYS_SPACE_KEY + "|")}&_count=500`),
      catalog(`Practitioner?_elements=id,name,extension&_count=${scoped ? 1000 : 2000}`),
      catalog(TRACKERS_QUERY),
    ]);
    const users = (practs.entry || []).map((e: any) => ({
      id: e.resource.id,
      name: e.resource.name?.[0]?.text ?? e.resource.id,
      login: (e.resource.extension || []).find((x: any) => x.url === EXT.githubLogin)?.valueString,
    }));
    const page = compositionToPage(c);
    const ctx = {
      nativeFilter: !!d.native,
      page: { id: page.draftOf ?? page.id, space: page.space, links: pageLinksOf(c) },
      spaces: spacesFromGroups((groups.entry || []).map((e: any) => e.resource)),
      trackers: joinTrackers((trackers.entry || []).map((e: any) => e.resource)).trackers,
      users,
      me: p.practitioner,
    };
    const out = await renderBlocks(compositionMarkdown(c), c, ctx, io);
    const str = (name: string, v?: string) => (v == null ? [] : [{ name, valueString: v }]);
    return d.fhirResponse(
      {
        resourceType: "Parameters",
        parameter: [
          { name: "page", valueReference: { reference: `Composition/${c.id}`, display: c.title } },
          ...out.embeds.map(({ embed, result }) => ({
            name: "embed",
            part: [
              { name: "kind", valueCode: embed.kind },
              ...str("query", embed.body),
              ...(result.followed
                ? [
                    {
                      name: "view",
                      valueReference: {
                        reference: "Basic/" + result.followed.id + "/_history/" + result.followed.version,
                        display: result.followed.title,
                      },
                    },
                    ...str("effectiveQuery", result.followed.query),
                  ]
                : []),
              ...result.searches.map((s) => ({ name: "search", valueString: `${d.publicBase()}/fhir/${s}` })),
              { name: "total", valueInteger: result.total },
              ...(result.approximate ? [{ name: "totalIsLowerBound", valueBoolean: true }] : []),
              { name: "truncated", valueBoolean: result.truncated },
              { name: "pageSize", valueInteger: embed.limit ?? PAGE_SIZE },
              ...str("error", result.error),
              ...result.notes.map((n) => ({ name: "note", valueString: n })),
              ...result.columns.map((col) => ({ name: "column", valueString: col.label })),
              ...result.rows.map((row) => ({
                name: "row",
                part: [
                  { name: "resource", valueReference: { reference: row.ref } },
                  { name: "link", valueString: `${d.publicBase()}${row.href}` },
                  ...result.columns.map((col) => ({
                    name: "cell",
                    part: [
                      { name: "column", valueString: col.label },
                      { name: "text", valueString: row.cells[col.id]?.text ?? "" },
                      ...(row.cells[col.id]?.problem ? [{ name: "problem", valueString: row.cells[col.id]!.problem }] : []),
                    ],
                  })),
                ],
              })),
            ],
          })),
          ...out.transclusions.map((t) => ({
            name: "transclusion",
            part: [
              { name: "ref", valueString: t.ref },
              ...(t.target ? [{ name: "target", valueReference: { reference: t.target, display: t.title } }] : []),
              ...(t.markdown != null ? [{ name: "markdown", valueMarkdown: t.markdown }] : []),
              ...str("missing", t.missing),
            ],
          })),
          ...(out.skipped ? [{ name: "note", valueString: `${out.skipped} more lists were not run (at most 12 per page)` }] : []),
        ],
      },
      200,
      new Headers({ "content-type": "application/fhir+json", "cache-control": "private, no-store" }),
    );
  }

  async function archivePage(id: string, restore: boolean, body: any, p: Principal, match: string | null) {
    if (!p.practitioner) throw new Denied(401, "Sign in to organize pages", "login");
    if (!match) throw new Denied(428, "Supply If-Match with the version you reviewed", "required");
    const current = await d.read("Composition/" + id);
    if (!current || isDraft(current) || pageTypeOf(current) !== "wiki-page" || !["final", "amended"].includes(current.status)) {
      throw new Denied(404, "Choose a published page", "not-found");
    }
    if (match !== 'W/"' + current.meta.versionId + '"') {
      throw new Denied(409, "The page changed. Reload to review it.", "conflict");
    }
    if (restore ? archiveRoot(current) !== id : !!archiveRoot(current)) {
      throw new Denied(409, "Choose the root of the branch in its current state.", "conflict");
    }
    const subject = current.subject.reference;
    if (
      body?.resourceType !== "Parameters" ||
      !Array.isArray(body.parameter) ||
      body.parameter.length !== 1 ||
      body.parameter[0]?.name !== "count" ||
      !Number.isSafeInteger(body.parameter[0].valueInteger)
    ) {
      throw new Denied(422, "Supply the reviewed branch size as count (valueInteger).", "invalid");
    }
    const rows = await scanAll(
      "Composition?subject=" +
        subject +
        "&status=final,amended&" +
        (restore ? "category=archived&" : "category:not=archived&") +
        "_elements=id,type,status,title,category,extension,meta&_count=500",
      d.read,
    );
    const ids = restore
      ? new Set<string>(rows.filter((c) => archiveRoot(c) === id).map((c) => c.id))
      : branchIds(rows.map(outlineRow).filter((r): r is OutlineRow => !!r), id);
    const count = paramOf(body, "count")?.valueInteger;
    if (!ids.has(id) || count !== ids.size) {
      throw new Denied(409, "Review the branch again. It contains " + ids.size + " published pages.", "conflict");
    }
    const versions = new Map(rows.map((r) => [r.id, r.meta?.versionId]));
    const list = [...ids];
    const writes: Write[] = [];
    for (let i = 0; i < list.length; i += 25) {
      const batch = list.slice(i, i + 25);
      const pages = await scanAll("Composition?_id=" + batch.join(",") + "&_count=25", d.read);
      if (pages.length !== batch.length) throw new Denied(409, "A page was removed. Reload the branch.", "conflict");
      for (const r of pages) {
        const { meta, ...data } = r;
        if (
          r.subject?.reference !== subject ||
          !ids.has(r.id) ||
          archiveRoot(r) !== (restore ? id : undefined) ||
          meta.versionId !== (r.id === id ? current.meta.versionId : versions.get(r.id))
        ) {
          throw new Denied(409, "The branch changed. Review it again.", "conflict");
        }
        writes.push({
          method: "PUT",
          type: "Composition",
          id: r.id,
          resource: archivedAs(data, restore ? undefined : id),
          ifMatch: 'W/"' + meta.versionId + '"',
          archiving: true,
          placing: true,
          editing: (restore ? "Restore" : "Archive") + " branch Composition/" + id,
        });
      }
    }
    const res = await d.getPipeline().send(writes, p, false);
    if (!res.ok) return res;
    return d.fhirResponse(await d.read("Composition/" + id), 200, new Headers({ "content-type": "application/fhir+json" }));
  }

  async function movePage(id: string, body: any, p: Principal, match: string | null) {
    if (!p.practitioner) throw new Denied(401, "Sign in to move a page", "login");
    if (body?.resourceType !== "Parameters" || !Array.isArray(body.parameter) || body.parameter.some((arg: any) => !arg?.name)) {
      throw new Denied(400, "Supply move Parameters", "invalid");
    }
    if (!match) throw new Denied(428, "Supply If-Match with the version you reviewed", "required");
    const parent = paramOf(body, "parent")?.valueReference?.reference;
    const root = paramOf(body, "root")?.valueBoolean === true;
    const before = paramOf(body, "before")?.valueReference?.reference;
    const last = paramOf(body, "last")?.valueBoolean === true;
    const valid = (s: unknown) => typeof s === "string" && /^Composition\/[\w.-]{1,64}$/.test(s);
    if (
      (paramOf(body, "before") && !before) ||
      (paramOf(body, "parent") && !parent) ||
      (paramOf(body, "last") && !last) ||
      (paramOf(body, "root") && !root) ||
      root === !!parent ||
      (parent && !valid(parent)) ||
      (before && (!valid(before) || last)) ||
      body.parameter.some((v: any) => !["parent", "root", "before", "last", "space", "preview", "review"].includes(v?.name)) ||
      new Set(body.parameter.map((v: any) => v.name)).size !== body.parameter.length
    ) {
      throw new Denied(422, "Choose a parent or root and optionally a before sibling or last position", "invalid");
    }
    const current = await d.read("Composition/" + id);
    if (!current || !outlineRow(current) || pageTypeOf(current) !== "wiki-page") {
      throw new Denied(404, "Choose a published page", "not-found");
    }
    if (match !== `W/"${current.meta.versionId}"`) {
      throw new Denied(409, "The page changed. Review its current location.", "conflict");
    }
    const group = refId(current.subject.reference, "Group")!;
    const destination = paramOf(body, "space")?.valueReference?.reference;
    const preview = paramOf(body, "preview")?.valueBoolean === true;
    const review = paramOf(body, "review")?.valueString;
    if (paramOf(body, "space") && !/^Group\/[A-Za-z0-9.-]{1,64}$/.test(destination ?? "")) {
      throw new Denied(422, "Choose a destination Group.", "invalid");
    }
    const target = destination ? refId(destination, "Group")! : group;
    const transfer = target !== group;
    if ((paramOf(body, "preview") || paramOf(body, "review")) && !transfer) {
      throw new Denied(422, "Supply a different space to review a transfer.", "invalid");
    }
    if (transfer) {
      const g = await d.readCached(destination);
      if (!g?.identifier?.some((i: any) => i.system === SYS_SPACE_KEY)) throw new Denied(422, "Choose a space.", "invalid");
    }
    const buildMoveWrites = async () => {
      const rows: OutlineRow[] = JSON.parse(await d.outlineJson(target));
      const snapshot = new Map(rows.map((r) => [r.id, r]));
      let plan: Placement[];
      try {
        plan = placements(transfer ? [...rows, outlineRow(current)!] : rows, id, refId(parent, "Composition"), last ? "" : refId(before, "Composition"));
      } catch (e) {
        throw new Denied(422, (e as Error).message, "invalid");
      }
      const children = transfer ? await descendants(id, d.read) : new Map<string, string>();
      for (const [child, par] of children) plan.push({ id: child, parent: par });
      const writes: Write[] = [];
      for (let i = 0; i < plan.length; i += 20) {
        const batch = plan.slice(i, i + 20);
        const ids = batch.flatMap((r) => [r.id, draftIdOf(r.id)]);
        const result = await d.read("Composition?_id=" + ids.join(",") + "&_count=" + ids.length);
        if (!result || result.link?.some((l: any) => l.relation === "next")) {
          throw new Denied(409, "Could not load every affected page. Try again.", "conflict");
        }
        const found = new Map<string, any>((result.entry || []).map((e: any) => [e.resource.id, e.resource]));
        for (const loc of batch) {
          const page = found.get(loc.id);
          const child = children.has(loc.id);
          const moving = transfer && (loc.id === id || child);
          const expected = moving ? current.subject.reference : "Group/" + target;
          const prior = loc.id === id ? outlineRow(current) : snapshot.get(loc.id);
          const actual = outlineRow(page);
          if (
            !page ||
            page.subject?.reference !== expected ||
            isDraft(page) ||
            (child
              ? compositionToPage(page).parent !== loc.parent
              : !actual || !prior || actual.parent !== prior.parent || actual.order !== prior.order || actual.title !== prior.title) ||
            (loc.id === id && page.meta.versionId !== current.meta.versionId)
          ) {
            throw new Denied(409, "The tree changed. Reload the page and try again.", "conflict");
          }
          if (child) loc.order = compositionToPage(page).order;
          for (const r of [page, found.get(draftIdOf(loc.id))]) {
            if (!r) continue;
            if (r !== page && (compositionToPage(r).draftOf !== loc.id || r.subject?.reference !== expected)) {
              throw new Denied(409, "Draft identity conflict", "conflict");
            }
            const { meta, ...data } = r;
            const resource = placed(data, loc);
            if (moving) resource.subject = { reference: destination };
            writes.push({
              method: "PUT",
              type: "Composition",
              id: r.id,
              resource,
              ifMatch: `W/"${meta.versionId}"`,
              placing: true,
              transferring: moving,
              editing: moving
                ? `Move branch Composition/${id} from Group/${group} to ${destination} under ${parent || "space root"}`
                : loc.id === id
                  ? `Move under ${parent || "space root"}${before ? " before " + before : last ? " at end" : ""}`
                  : "Keep sibling order while placing Composition/" + id,
            });
          }
        }
      }
      return { rows, writes };
    };

    const { rows, writes } = await buildMoveWrites();
    if (transfer) {
      const summary = transferSummary(writes.filter((w) => w.transferring).map((w) => w.resource), rows);
      const fingerprint = d.sign(
        "branch-move:" +
          JSON.stringify([
            id,
            destination,
            parent,
            before,
            last,
            summary,
            writes.map((w) => [w.id, w.ifMatch, w.resource.extension?.find((e: any) => e.url === EXT_PAGE.order)?.valueDecimal]).sort(),
          ]),
      );
      if (preview) {
        if (p.agent) {
          for (const w of writes) {
            w.current = await d.read("Composition/" + w.id);
            await d.getAgents().checkScope(w, writes, p.agent);
          }
        }
        return d.fhirResponse(
          {
            resourceType: "Parameters",
            parameter: [
              { name: "review", valueString: fingerprint },
              ...(["pages", "archived", "preliminary", "drafts"] as const).map((name) => ({ name, valueInteger: summary[name] })),
              ...summary.warnings.map((valueString) => ({ name: "warning", valueString })),
            ],
          },
          200,
          new Headers({ "content-type": "application/fhir+json" }),
        );
      }
      if (!review || review !== fingerprint) {
        throw new Denied(409, "Review the latest branch and destination before moving.", "conflict");
      }
    }
    let res = await d.getPipeline().send(writes, p, false);
    // Within-space $move only takes If-Match for the published page; if a concurrent co-edit
    // autosave bumped a draft's versionId mid-move, retry once while the published page still matches.
    if (!res.ok && !transfer && (res.status === 409 || res.status === 412)) {
      const latestPage = await d.read("Composition/" + id);
      if (latestPage && match === `W/"${latestPage.meta?.versionId}"`) {
        const retried = await buildMoveWrites();
        res = await d.getPipeline().send(retried.writes, p, false);
      }
    }
    if (!res.ok) return res;
    return d.fhirResponse(await d.read("Composition/" + id), 200, new Headers({ "content-type": "application/fhir+json" }));
  }

  async function tickItem(pageId: string, body: any, p: Principal): Promise<Response> {
    if (!p.practitioner) {
      throw new Denied(401, "Choose an account (X-Stoke-Acting-As: <Practitioner id>) before ticking an item", "login");
    }
    const item = paramOf(body, "item")?.valueString;
    const done = paramOf(body, "done")?.valueBoolean;
    if (!item || typeof done !== "boolean") {
      throw new Denied(400, "$tick takes a Parameters with item (valueString: the action item's id) and done (valueBoolean)", "invalid");
    }
    const boxes = (res: any, text: string) => {
      let count = 0;
      editSections(res.section || [], (md) => {
        count += checklistItems(md, () => undefined).filter((x) => x.text === text).length;
        return undefined;
      });
      return count;
    };
    const updateResource = (res: any, text: string) => {
      if (boxes(res, text) !== 1) {
        throw new Denied(409, "This checkbox cannot be uniquely identified. Edit it directly on the page.", "conflict");
      }
      if (dataOn(res)) {
        return editStructuredResource(res, (md) => tickInMarkdown(md, text, done));
      }
      const nextSections = editSections(res.section || [], (md) => tickInMarkdown(md, text, done));
      if (!nextSections) return undefined;
      const { meta: _m, ...rest } = res;
      return { ...rest, section: nextSections };
    };
    for (let attempt = 0; ; attempt++) {
      const page = await d.read(`Composition/${pageId}`);
      if (!page || !isPageResource(page) || isDraft(page)) {
        throw new Denied(404, `Composition/${pageId} is not a wiki page`, "not-found");
      }
      const it = actionsOf(page).find((x) => x.id === item);
      if (!it) throw new Denied(404, `Composition/${pageId} has no action item ${item}`, "not-found");
      const nextPage = updateResource(page, it.text);
      const draft = await d.read(`Composition/${draftIdOf(pageId)}`);
      // Saving a draft recomputes its index of action items, which can drop or renumber this one
      // (a box that no longer names a person). The same line in the draft is still the same box.
      const draftText = draft && (
        actionsOf(await d.stampPage(structuredClone(draft), draft)).find((x) => x.id === item)?.text ??
        (boxes(draft, it.text) === 1 ? it.text : undefined)
      );
      const nextDraft = draftText !== undefined ? updateResource(draft, draftText) : undefined;
      const draftState = !draft ? "none" : draftText === undefined ? "missing" : nextDraft ? "ticked" : "unchanged";
      const what = `${done ? "tick" : "untick"}: ${it.text}${draftState === "missing" ? " (the draft no longer has this item; left alone)" : ""}`;
      const writes: Write[] = [];
      if (nextPage) {
        writes.push({ method: "PUT", type: "Composition", id: pageId, resource: nextPage, ifMatch: `W/"${page.meta.versionId}"`, editing: what });
      }
      if (nextDraft) {
        writes.push({ method: "PUT", type: "Composition", id: draft.id, resource: nextDraft, ifMatch: `W/"${draft.meta.versionId}"`, editing: what });
      }
      if (writes.length) {
        const res = await d.getPipeline().send(writes, p, false);
        // An autosave of the open draft can land between the read and the write: read it again.
        if ((res.status === 409 || res.status === 412) && attempt < 2) continue;
        if (!res.ok) return res;
      }
      // Tick the open co-editing room too, so its next autosave doesn't revert the box. The room can
      // be ahead of the saved draft, so this doesn't depend on what the draft had.
      const texts = [...new Set([draftText, it.text].filter((x) => x !== undefined))];
      // The room changes outside the write pipeline, so check this person or token against it here.
      const refused = await mayEditRoom(p, pageId);
      if (refused && !writes.length) throw new Denied(403, refused);
      if (!refused) d.getLive().docs.transformLiveMarkdown(
        `Composition/${draftIdOf(pageId)}`,
        (md) => {
          for (const text of texts) {
            const next = tickInMarkdown(md, text, done);
            if (next !== undefined) return next;
          }
          return md;
        },
        p,
      );
      return d.fhirResponse(
        writes.length ? await d.read(`Composition/${pageId}`) : page,
        200,
        new Headers({ "content-type": "application/fhir+json", "x-stoke-tick-draft": draftState }),
      );
    }
  }

  async function renamePages(id: string, body: any, p: Principal): Promise<Response> {
    if (!p.practitioner) {
      throw new Denied(401, "Choose an account (X-Stoke-Acting-As: <Practitioner id>) before renaming", "login");
    }
    const c = await d.read(`Composition/${id}`);
    if (!c || !isPageResource(c) || isDraft(c)) {
      throw new Denied(404, `Composition/${id} is not a wiki page`, "not-found");
    }
    const prop = paramOf(body, "property")?.valueString;
    const to = paramOf(body, "to")?.valueString;
    const title = paramOf(body, "title")?.valueString;
    let targets: any[] = [];
    let edit: (md: string) => string;
    let what: string;
    const search = async (q: string) => ((await d.read(q))?.entry || []).map((e: any) => e.resource);
    const loadTargets = async (): Promise<any[]> => {
      if (prop && to) {
        const pages = await search(`Composition?from-template:below=${encodeURIComponent(`Composition/${id}/_history/`)}&_count=500`);
        const drafts = pages.length ? await search(`Composition?_id=${pages.map((x: any) => draftIdOf(x.id)).join(",")}&_count=500`) : [];
        const tplDraft = await d.read(`Composition/${draftIdOf(id)}`);
        return [c, ...(tplDraft ? [tplDraft] : []), ...pages, ...drafts];
      }
      const refs = await search(`Composition?link-target=Composition/${id}&_count=500`);
      return refs.filter((x: any) => x.id !== id);
    };
    if (prop && to) {
      if (pageTypeOf(c) !== "wiki-template") {
        throw new Denied(422, "Renaming a property is done on the template that declares it", "invalid");
      }
      edit = (md) => renamePropLabel(md, prop, to);
      what = `rename property ${prop} to ${to}`;
    } else if (title) {
      edit = (md) => renameRefs(md, title, c.title);
      what = `rewrite references to “${title}” as “${c.title}”`;
    } else {
      throw new Denied(400, "$rename takes property and to (on a template), or title (the page's old title)", "invalid");
    }

    let changedCount = 0;
    let liveDraftDocs = new Set<string>();
    for (let attempt = 0; attempt < 3; attempt++) {
      targets = [...new Map((await loadTargets()).map((t) => [t.id, t])).values()];
      liveDraftDocs = new Set(targets.map((t) => `Composition/${isDraft(t) ? t.id : draftIdOf(t.id)}`));
      const writes: Write[] = [];
      for (const t of targets) {
        if (dataOn(t)) {
          const updated = editStructuredResource(t, edit);
          if (!updated) continue;
          writes.push({ method: "PUT", type: "Composition", id: t.id, resource: updated, ifMatch: `W/"${t.meta.versionId}"`, editing: what });
          continue;
        }
        const next = editAllSections(t.section || [], edit);
        if (JSON.stringify(next) === JSON.stringify(t.section || [])) continue;
        const { meta: _m, ...rest } = t;
        writes.push({ method: "PUT", type: "Composition", id: t.id, resource: { ...rest, section: next }, ifMatch: `W/"${t.meta.versionId}"`, editing: what });
      }
      changedCount = writes.length;
      if (!writes.length) break;
      const res = await d.getPipeline().send(writes, p, false);
      if (res.ok) break;
      if ((res.status === 409 || res.status === 412) && attempt < 2) continue;
      return res;
    }
    // Propagate the rename transform into any active live WebSocket co-editing rooms via minimal
    // Yjs diff so connected editors see the update live without losing typing or clobbering PG.
    for (const draftDoc of liveDraftDocs) {
      // A room can hold unsaved text that no write above covered. Leave it alone unless they may edit it.
      if (await mayEditRoom(p, draftDoc.slice("Composition/".length).replace(/-draft$/, ""))) continue;
      d.getLive().docs.transformLiveMarkdown(draftDoc, edit, p);
    }
    return d.fhirResponse(
      { resourceType: "Parameters", parameter: [{ name: "changed", valueInteger: changedCount }] },
      200,
      new Headers({ "content-type": "application/fhir+json" }),
    );
  }

  /** Why someone may not change the open co-editing room of a page, or undefined if they may or none is open. */
  async function mayEditRoom(p: Principal, pageId: string): Promise<string | undefined> {
    const doc = `Composition/${draftIdOf(pageId)}`;
    return d.getLive().docs.session(doc) ? mayWriteDoc(p, doc, true) : undefined;
  }

  async function mayWriteDoc(p: Principal, doc: string, structuredPages: boolean): Promise<string | undefined> {
    const id = doc.replace(/^Composition\//, "");
    const draft = await d.readCached(`Composition/${id}`);
    let resource: any;
    if (draft) {
      const { meta: _m, ...rest } = draft;
      resource = rest;
    } else {
      const page = await d.readCached(`Composition/${id.replace(/-draft$/, "")}`);
      if (!page || !isPageResource(page) || isDraft(page) || draftIdOf(page.id) !== id) {
        return `${doc} is not the draft of a wiki page`;
      }
      resource = draftComposition(page, contentOf(compositionToPage(page)));
    }
    if (!structuredPages && dataOn(resource)) {
      return "This page now uses structured fields. Copy any unsaved edits, then reload to join.";
    }
    const w: Write = {
      method: "PUT",
      type: "Composition",
      id,
      resource,
      current: draft,
      ifMatch: draft ? `W/"${draft.meta?.versionId}"` : undefined,
    };
    try {
      await d.getPipeline().check(w, p.practitioner, [w], [], p.agent);
      return;
    } catch (e) {
      if (e instanceof Denied) return e.message;
      throw e;
    }
  }

  /** Whether each field of a structured page's form repeats (empty when the form cannot be found). */
  async function formRepeats(data: StructuredData): Promise<Record<string, boolean>> {
    const form = data.schema ?? (await d.readCached(`Questionnaire/${data.form}`));
    return Object.fromEntries((form?.item ?? []).map((f: any) => [f.linkId, f.repeats === true]));
  }

  /**
   * The version the room and the saved draft have in common: usually `base`, the last one the room
   * heard of. A later version stamped with the room's lineage (an editor's explicit checkpoint, or an
   * autosave whose answer was lost) may be a closer one, and merging that from `base` would repeat its
   * text. But the stamp says only where it came from: an editor's save can be stored before its typing
   * reaches the room. It counts when the room is known to have had what it holds: its editor said so
   * after sending it (`seen`), or the snapshot, or an earlier one (`held`), has all its changes.
   * Otherwise the live room must look again ("stale"), until it asks to merge instead (`late`).
   */
  async function commonVersion(id: string, existing: any, snap: RoomSnapshot): Promise<"stale" | { base: any; late: boolean }> {
    const prefix = `Composition/${id}/_history/`;
    const version = (ref?: string | null) => (ref?.startsWith(prefix) ? Number(ref.slice(prefix.length)) : 0);
    const from = version(snap.base), last = Number(existing.meta?.versionId);
    // Editors report `seen`, so a version that isn't stored proves nothing.
    const seen = version(snap.seen) <= last ? version(snap.seen) : 0;
    let base: any, late = false;
    for (let v = last; v > Math.max(from, last - 1 - MAX_LINEAGE_LOOKBACK); v--) {
      const c = v === last ? existing : await d.read(prefix + v);
      if (lineageOf(c) !== snap.lineage) continue;
      if (v <= seen) return { base: c, late };
      base ??= await d.read(snap.base!);
      if ([snap, ...(snap.held ?? [])].some((s) => hasChangesOf(s, base, c))) return { base: c, late };
      if (snap.seen !== undefined && !snap.late) return "stale";
      late = Boolean(snap.late);
    }
    return { base: base ?? (await d.read(snap.base!)), late };
  }

  /** Server-side Yjs seed hook (R4): load initial title/markdown/structured/base from draft or page. */
  async function docSeed(doc: string) {
    const id = doc.replace(/^Composition\//, "");
    const draft = await d.read(`Composition/${id}`);
    const source = draft ?? (await d.read(`Composition/${id.replace(/-draft$/, "")}`));
    if (!source || !isPageResource(source)) return undefined;
    const parsed = compositionToPage(source);
    const structured = dataOn(source) ?? null;
    const sur = structured ? structuredSurrounding(parsed) : undefined;
    return {
      title: parsed.title,
      markdown: structured ? "" : sectionsToMarkdown(parsed.sections),
      structured,
      before: sur?.before,
      after: sur?.after,
      ...(structured ? { repeats: await formRepeats(structured) } : {}),
      base: `Composition/${source.id}/_history/${source.meta?.versionId ?? "1"}`,
    };
  }

  /** Server-side Yjs debounced persistence hook (R4): save draft via the normal write pipeline. */
  async function docPersist(doc: string, snap: RoomSnapshot): Promise<DocSaved | undefined> {
    const id = doc.replace(/^Composition\//, "");
    const pageId = id.replace(/-draft$/, "");
    const page = await d.read(`Composition/${pageId}`);
    if (!page || !isPageResource(page)) return undefined;
    const parsedPage = compositionToPage(page);
    for (let attempt = 0; attempt < 2; attempt++) {
      const existing = await d.read(`Composition/${id}`);
      const draftPrefix = `Composition/${id}/_history/`;
      // If this room was based on an existing draft that has since been deleted (discarded),
      // never recreate it from an in-flight autosave.
      if (!existing && snap.base?.startsWith(draftPrefix)) return undefined;

      let title = snap.title;
      let markdown = snap.markdown;
      let structured = snap.structured;
      let mergedTitle: string | undefined;
      let mergedMarkdown: string | undefined;
      let before = snap.before ?? "";
      let after = snap.after ?? "";
      let mergedLate = false;
      let merged: { mergedStructured: StructuredData; mergedBefore: string; mergedAfter: string } | undefined;

      const existingRef = existing?.meta?.versionId ? `${draftPrefix}${existing.meta.versionId}` : undefined;
      if (existing && snap.base && existingRef !== snap.base) {
        // The draft changed outside this room (e.g. $tick or an agent write):
        // 3-way merge the external changes against snap.base instead of silently reverting them.
        const common = await commonVersion(id, existing, snap);
        if (common === "stale") return { stale: existingRef!, base: snap.base, hash: "" };
        const { base: baseDoc, late } = common;
        mergedLate = late;
        const existingParsed = compositionToPage(existing);
        const existingStructured = snapshotOf(existing);
        // Form answers and free text can't be merged. If the saved draft changed kind and this room
        // didn't, keep the saved one and let the room's editors open it.
        if (
          Boolean(existingStructured) !== Boolean(structured) &&
          (!baseDoc || Boolean(snapshotOf(baseDoc)) !== Boolean(existingStructured))
        ) {
          throw Object.assign(
            new Error(
              existingStructured
                ? "This draft now uses a form. Text that was not saved yet is kept in this browser."
                : "This draft no longer uses a form. Answers that were not saved yet are kept in this browser.",
            ),
            { status: 409, reload: true },
          );
        }
        if (baseDoc?.title && existingParsed.title !== baseDoc.title && (late || title === baseDoc.title)) {
          title = existingParsed.title;
          mergedTitle = title;
        }
        if (structured && existingStructured) {
          const m = mergeStructuredData(snapshotOf(baseDoc), { data: structured, before, after }, existingStructured, await formRepeats(structured), late);
          if (docHash("", "", m) !== docHash("", "", { data: structured, before, after })) {
            structured = m.data;
            before = m.before;
            after = m.after;
            merged = { mergedStructured: m.data, mergedBefore: before, mergedAfter: after };
          }
        } else if (!structured && !existingStructured && (baseDoc || late)) {
          const baseMd = baseDoc ? sectionsToMarkdown(compositionToPage(baseDoc).sections) : "";
          const existingMd = sectionsToMarkdown(existingParsed.sections);
          const next = (late ? mergeCopies : merge3)(baseMd, markdown, existingMd);
          if (next !== markdown) mergedMarkdown = markdown = next;
        }
      }

      const nextSections = structured
        ? structuredToSections(structured, before, after)
        : markdownToSections(markdown);
      const content = {
        title,
        sections: nextSections,
        parent: parsedPage.parent,
        order: parsedPage.order,
        structured,
      };
      let resource = draftComposition(page, content, existing ?? undefined);
      if (structured !== undefined) {
        resource = applyData(resource, structured);
      }
      const ifMatch = existing?.meta?.versionId ? `W/"${existing.meta.versionId}"` : undefined;
      const res = await d.getPipeline().send(
        [
          {
            method: "PUT",
            type: "Composition",
            id,
            resource,
            ifMatch,
            lineage: snap.lineage,
            coauthors: snap.contributors,
          },
        ],
        snap.actor as Principal,
        true,
      );
      if (!res.ok) {
        if ((res.status === 409 || res.status === 412) && attempt === 0) continue;
        const body = await res.json().catch(() => undefined);
        throw Object.assign(
          new Error(body?.issue?.[0]?.diagnostics || `Draft save failed (HTTP ${res.status})`),
          { status: res.status },
        );
      }
      const saved = await res.json().catch(() => undefined);
      const version = saved?.meta?.versionId ?? "1";
      const hash = docHash(
        title,
        structured ? "" : markdown,
        structured ? { data: structured, before, after } : null,
      );
      return {
        base: `Composition/${id}/_history/${version}`,
        hash,
        ...(mergedLate ? { late: true } : {}),
        ...(mergedTitle !== undefined ? { mergedTitle } : {}),
        ...(mergedMarkdown !== undefined ? { mergedMarkdown } : {}),
        ...merged,
      };
    }
    return undefined;
  }

  return {
    inTree,
    publish,
    renderPage,
    archivePage,
    movePage,
    tickItem,
    renamePages,
    mayWriteDoc,
    docSeed,
    docPersist,
  };
}

export type WikiOps = ReturnType<typeof createWikiOps>;
