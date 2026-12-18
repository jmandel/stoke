// Private, offline ConfiForms projection directly from SQLite in memory.
// Never emits intermediate .zst bundles.
import assert from "node:assert/strict";
import { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isIdentityScope } from "../../src/community/account";
import { convertStorage } from "../../src/port/confluence";
import { sha } from "../../src/port/confluenceAuthors";
import type { ArchivedFormPage } from "../../src/port/confluenceForms";
import { resolveIngestionPaths, type SiteName } from "../../src/port/sitePolicy";
import type { PageFormBlock } from "../../src/wiki/pageForm";
import { collectionExtension } from "../../src/forms/collection";
import config from "../../deploy/ingestion.json";
import { releasePages } from "../demo-release";
import { documentCollection, archiveCollection, checkBlocks, type ApprovedForms, type Review } from "./package";
import type { pageAnchors, FormDecision } from "./placement";
import { collectionId } from "./source";
import { siteResource, formsPolicy, publicContext, scrub } from "./site";
import { replay } from "./replay";

type Collection = {
  page: number;
  collection: string;
  identifierSystem: string;
  questionnaire: string;
  status: string;
  entries: number | null;
  hiddenFields: string[];
  family: string;
  suggestedResponse?: string;
};
type Placement = {
  page: number;
  version: number;
  storage: number;
  collection: string;
  questionnaire: string;
  controls: ReturnType<typeof pageAnchors>;
};

export function parseDecisions(input: any): Record<string, FormDecision> {
  assert(
    input?.version === 1 && input.decisions && typeof input.decisions === "object" && !Array.isArray(input.decisions),
    "Expected form decisions version 1",
  );
  const claimed = new Set<string>();
  const validKey = (x: any) =>
    Number.isSafeInteger(x?.page) &&
    x.page > 0 &&
    typeof x.name === "string" &&
    x.name.trim() &&
    !/attend/i.test(x.name);
  for (const [key, d] of Object.entries<FormDecision>(input.decisions)) {
    const mapped = d.source !== undefined || d.templateName !== undefined;
    const choice = d.preferredEntry !== undefined || d.fingerprint !== undefined;
    if (mapped) {
      assert(typeof d.reviewer === "string" && d.reviewer.trim(), "Missing mapping reviewer " + key);
      if (d.source !== undefined) {
        assert(validKey(d.source), "Invalid current form key " + key);
        const live = collectionId(String(d.source.page), d.source.name);
        assert(!claimed.has(live) && !Object.hasOwn(input.decisions, live), "Conflicting form aliases " + key);
        claimed.add(live);
      }
      if (d.templateName !== undefined)
        assert(
          typeof d.templateName === "string" && d.templateName.trim() && !/attend/i.test(d.templateName),
          "Invalid template name " + key,
        );
    }
    assert(
      validKey(d) &&
        key === collectionId(String(d.page), d.name) &&
        typeof d.reason === "string" &&
        d.reason.trim() &&
        d.reason !== "review-again" &&
        (mapped || choice) &&
        (!choice ||
          (/^[0-9a-f]{32}$/.test(d.fingerprint ?? "") &&
            (d.preferredEntry === null || (typeof d.preferredEntry === "string" && d.preferredEntry.trim())))),
      "Invalid presentation decision " + key,
    );
  }
  return input.decisions;
}

export function inspect(
  dbPath: string,
  packet: string | null,
  selectedRun?: number,
  decisions: Record<string, FormDecision> = {},
) {
  const files = new Map<string, string[]>();
  const report = replay(
    dbPath,
    (name, data) => {
      if (!files.has(name)) files.set(name, []);
      files.get(name)!.push(data);
    },
    selectedRun,
    decisions,
  );
  const run = report.run;
  const pins = [];
  for (const [name, lines] of files) {
    const digest = sha(lines.join(""));
    if (packet) assert(sha(readFileSync(join(packet, name))) === digest, "Changed ConfiForms file " + name);
    pins.push([name, digest]);
  }
  const rows = <T>(name: string): T[] => (files.get(name + ".ndjson") ?? []).map((line) => JSON.parse(line));
  const forms = new Map(rows<any>("Questionnaire").map((q) => [q.url + "|" + q.version, q]));
  const responses = new Map<string, any[]>();
  for (const r of rows<any>("QuestionnaireResponse")) {
    const system = r.identifier.system;
    if (!responses.has(system)) responses.set(system, []);
    responses.get(system)!.push(r);
  }
  const collections = new Map(rows<Collection>("collections").map((c) => [c.collection, c]));
  const links = rows<Placement>("placements");
  const sources = new Map<number, { version: number; xml: string; xmlSha256: string }>();
  const db = new Database(dbPath, { readonly: true });
  try {
    const source = db.query<{ version: number; xml: Uint8Array }, [number, number]>(
      "select version,xml from source_pages where run=? and page=?",
    );
    for (const { page, version } of links) {
      if (sources.has(page)) continue;
      const row = source.get(run, page);
      assert(row && row.version === version, "Missing source page or changed version");
      const xml = Buffer.from(Bun.zstdDecompressSync(row.xml)).toString();
      const xmlSha256 = sha(xml);
      pins.push([String(page), xmlSha256]);
      sources.set(page, { version, xml, xmlSha256 });
    }
  } finally {
    db.close();
  }
  const snapshot = sha(JSON.stringify(pins));
  function placement(p: Placement, full: boolean): ArchivedFormPage["anchors"] {
    const c = collections.get(p.collection);
    assert(
      c && c.page === p.storage && c.questionnaire === p.questionnaire && p.controls.length,
      "Missing ConfiForms placement or collection mismatch",
    );
    const q = forms.get(c.questionnaire);
    assert(q && p.version === sources.get(p.page)?.version, "Stale placement or missing form");
    const fields = new Set(q.item.map((i: any) => i.linkId));
    return p.controls.map(({ macro, id, start, end, mode, columns }) => {
      assert(id, "Missing source macro id");
      // Even a closed registration control must keep its own storage
      // collection when another form on the host has the same local name.
      const base = { collection: "Basic/" + c.collection };
      let block: PageFormBlock;
      if (mode === "definition" || mode === "register") block = { ...base, view: mode };
      else if (!full) block = { ...base, view: "unavailable" };
      else {
        if (mode === "request")
          block = {
            ...base,
            view: "answer",
            ...(c.suggestedResponse && { preferred: "QuestionnaireResponse/" + c.suggestedResponse }),
          };
        else {
          assert(mode === "history" || mode === "list" || mode === "table");
          block = { ...base, view: mode };
          if (columns) {
            const implicit = !columns.length && config.content.forms.implicitColumns.includes(c.family);
            block.columns = implicit
              ? q.item
                  .filter((i: any) => i.type !== "display" && !c.hiddenFields.includes(i.linkId))
                  .map((i: any) => i.linkId)
              : [...new Set(columns.filter((k) => fields.has(k)))];
          }
        }
      }
      return { macro, id, start, end, block };
    });
  }

  function pagesFor(approved: Map<Placement, boolean>, documents = new Map<string, PageFormBlock[]>()) {
    const pages = new Map<number, ArchivedFormPage>();
    for (const p of links) {
      if (!approved.has(p)) continue;
      const { version, xmlSha256 } = sources.get(p.page)!;
      if (!pages.has(p.page)) pages.set(p.page, { page: p.page, version, xmlSha256, anchors: [] });
      const blocks = documents.get(p.collection);
      const anchors = placement(p, approved.get(p)!);
      if (blocks) {
        assert(
          p.storage === p.page && anchors.length === 1 && p.controls[0].mode === "request",
          "Review changed document placement",
        );
        pages.get(p.page)!.anchors.push(...blocks.map((block) => ({ ...anchors[0], block })));
      } else pages.get(p.page)!.anchors.push(...anchors);
    }
    for (const archivedForms of pages.values()) {
      const { page, version, anchors } = archivedForms;
      anchors.sort((a, b) => a.start - b.start);
      const { markdown } = convertStorage(sources.get(page)!.xml, {
        pageId: String(page),
        sourceVersion: version,
        archivedForms,
      });
      checkBlocks(markdown, archivedForms);
    }
    return [...pages.values()];
  }
  const readable = (c: Collection) => c.status === "exported" || c.status === "empty";
  // Exercise every placement without granting or exporting any of them.
  const pages = pagesFor(new Map(links.map((p) => [p, readable(collections.get(p.collection)!)])));
  const summary = {
    run,
    snapshot,
    pages: pages.length,
    controls: pages.reduce((n, p) => n + p.anchors.length, 0),
    collections: collections.size,
    questionnaires: forms.size,
    responses: report.responses,
    denied: report.denied,
  };

  function approve(
    review: Review,
    incremental = false,
    unavailable: Placement[] = [],
    titles?: Map<number, string>,
  ): ApprovedForms {
    assert(review.snapshot === snapshot && Array.isArray(review.grants), "Expected grants for this exact snapshot");
    const approved = new Map<Placement, boolean>(unavailable.map((p) => [p, false]));
    const selected = new Map<string, string>();
    const documents = new Map<string, PageFormBlock[]>();
    const emitted = new Set<string>();
    const pkg: ApprovedForms = { format: 2, snapshot, pages: [], collections: [], resources: [] };
    for (const grant of review.grants) {
      assert(
        Object.keys(grant).sort().join(",") === "access,collection,pages,reviewer,scope",
        "Invalid whole-collection grant",
      );
      const c = collections.get(grant.collection);
      assert(c && !pkg.collections.some((g) => g.collection === c.collection), "Unknown or duplicate collection grant");
      const { scope, access, reviewer, pages } = grant;
      const full = access === "all-records-and-fields";
      assert(
        (full ? readable(c) : access === "definition") &&
          typeof scope === "string" &&
          scope !== "authority" &&
          !isIdentityScope(scope) &&
          /^[a-z][a-z0-9.-]{0,63}$/.test(scope) &&
          typeof reviewer === "string" &&
          reviewer.trim() &&
          Array.isArray(pages) &&
          pages.includes(c.page) &&
          pages.length === new Set(pages).size,
        "Invalid grant, missing storage page or inaccessible answers",
      );
      const q = forms.get(c.questionnaire)!;
      if (!selected.has(q.id)) {
        selected.set(q.id, scope);
        pkg.resources.push({ scope, resource: q });
      }
      assert(selected.get(q.id) === scope, "Shared form has conflicting scope grants");
      const records = full ? (responses.get(c.identifierSystem) ?? []) : [];
      assert(!full || records.length === c.entries, "Wrong response count");
      const shared =
        titles && links.some((p) => p.collection === c.collection && p.controls.some((x) => x.mode === "request"))
          ? documentCollection(q)
          : undefined;
      const target = shared ?? archiveCollection(c.collection, c.page, q);
      if (!emitted.has(target.id)) {
        pkg.resources.push({ scope, resource: target });
        emitted.add(target.id);
      }
      const title = titles?.get(c.page);
      if (shared) {
        assert(title?.trim() && pages.length === 1 && scope === "public", "Missing document title or nonlocal form");
        // Display every completed response, including both records in legacy
        // pairs. The reviewed primary, if any, comes first.
        const ordered = records
          .filter((r) => r.status === "completed" || r.status === "amended")
          .sort((a, b) => Number(b.id === c.suggestedResponse) - Number(a.id === c.suggestedResponse));
        documents.set(
          c.collection,
          ordered.length
            ? ordered.map((r) => ({ view: "answer", response: "QuestionnaireResponse/" + r.id }))
            : [{ collection: "Basic/" + target.id, view: "unavailable" }],
        );
      }
      for (const resource of records) {
        pkg.resources.push({
          scope,
          resource: {
            ...resource,
            extension: [collectionExtension(target.id)],
            ...(shared && { subject: { reference: "Composition/cf-" + c.page, display: title } }),
          },
        });
      }
      for (const page of pages) {
        const link: Placement | undefined = links.find((p) => p.page === page && p.collection === c.collection);
        assert(link, "Page does not host the granted collection");
        approved.set(link, full);
      }
      pkg.collections.push({
        ...grant,
        storage: c.page,
        system: c.identifierSystem,
        form: q.id,
        count: records.length,
        ...(shared && { document: { title: title!, ...(c.suggestedResponse && { preferred: c.suggestedResponse }) } }),
      });
    }
    pkg.pages = pagesFor(approved, documents);
    if (incremental)
      for (const page of pkg.pages) {
        const xml = sources.get(page.page)!.xml;
        const ctx = { pageId: String(page.page), sourceVersion: page.version };
        const before = convertStorage(xml, ctx).markdown.trim();
        const after = convertStorage(xml, { ...ctx, archivedForms: page }).markdown.trim();
        checkBlocks(after, page);
        page.replacement = { before, after };
      }
    return pkg;
  }
  // Scope is determined by the imported storage Composition. A cross-page
  // widget cannot grant access to answers from a missing or private space.
  function forSite(site: SiteName, hosted: Set<number>, titles?: Map<number, string>) {
    const policy = formsPolicy(site);
    assert(config.content.forms.scope === "hosted-pages");
    const grants: Review["grants"] = [];
    const missing: Placement[] = [];
    const hidden = new Map<string, string[]>();
    for (const c of collections.values()) {
      const onSite = links.filter((p) => p.collection === c.collection && hosted.has(p.page));
      if (!onSite.length) continue;
      if (!hosted.has(c.page)) {
        assert(
          onSite.every((p) => p.controls.every((x) => x.mode === "table" || x.mode === "list")),
          "Review missing form host",
        );
        missing.push(...onSite);
        continue;
      }
      const display = onSite.some((p) =>
        p.controls.some((x) => ["request", "history", "list", "table"].includes(x.mode)),
      );
      // A registration button alone is not a public listing of respondents.
      const answers = readable(c) && (policy.answers === "readable" || display);
      grants.push({
        collection: c.collection,
        scope: "public",
        reviewer: "hosted wiki import",
        access: answers ? "all-records-and-fields" : "definition",
        pages: onSite.map((p) => p.page),
      });
      hidden.set(c.identifierSystem, c.hiddenFields);
    }
    const publishedTitles =
      titles &&
      new Map([...titles].map(([id, title]) => [id, policy.redact === "public-archive" ? scrub(title) : title]));
    const pkg = approve({ snapshot, grants }, true, missing, publishedTitles);
    pkg.site = site;
    if (policy.redact === "public-archive")
      for (const { replacement } of pkg.pages)
        if (replacement) {
          replacement.before = publicContext(replacement.before);
          replacement.after = publicContext(replacement.after);
        }
    for (const row of pkg.resources)
      row.resource = siteResource(row.resource, site, hidden.get(row.resource.identifier?.system));
    assert(pkg.pages.length === pages.filter((p) => hosted.has(p.page)).length, "Incomplete page coverage");
    return pkg;
  }
  return { summary, approve, forSite, rows, run };
}

export type SiteFormsOptions = {
  exportsRoot?: string;
  overlayDir?: string;
  formsDb?: string;
  confluenceDb?: string;
  decisionsPath?: string;
  run?: number;
};

// Build a site's redacted ConfiForms projection directly from SQLite in memory.
export function buildSiteForms(site: SiteName, opts: SiteFormsOptions = {}): ApprovedForms {
  formsPolicy(site);
  const defaults = resolveIngestionPaths();
  const root = opts.exportsRoot ?? defaults.exportsRoot;
  const overlay = opts.overlayDir ?? process.env.STOKE_FORMS_OVERLAY ?? defaults.overlays.forms;
  const formsDb = opts.formsDb ?? join(root, config.exports.forms);
  const confluenceDb = opts.confluenceDb ?? join(root, config.exports.confluence);
  const decisionsPath = opts.decisionsPath ?? join(overlay, "decisions.json");
  const decisions = existsSync(decisionsPath) ? parseDecisions(JSON.parse(readFileSync(decisionsPath, "utf8"))) : {};
  const { forSite, rows } = inspect(formsDb, null, opts.run, decisions);
  const hosts = new Map(releasePages(confluenceDb).map((p) => [Number(p.id), p.version_number]));
  const placements = rows<Placement>("placements");
  const hosted = new Set<number>();
  const titles = new Map<number, string>();
  const wiki = new Database(confluenceDb, { readonly: true });
  try {
    const title = wiki.query<{ title: string }, [number]>("select title from pages where id=?");
    for (const p of placements) {
      if (!hosts.has(p.page)) continue;
      assert(hosts.get(p.page) === p.version, "Refresh mismatched wiki and form exports for page " + p.page);
      hosted.add(p.page);
      if (!titles.has(p.page)) titles.set(p.page, title.get(p.page)!.title);
    }
  } finally {
    wiki.close();
  }
  assert(hosted.size, "No form placements match the hosted pages");
  return forSite(site, hosted, titles);
}

if (import.meta.main) {
  process.umask(0o077);
  const [db, runArg, ...extra] = process.argv.slice(2);
  assert(
    db && !extra.length && (runArg === undefined || /^[1-9]\d*$/.test(runArg)),
    "Usage: prepare.ts ARCHIVE_DB [RUN]",
  );
  const { summary } = inspect(db, null, runArg ? Number(runArg) : undefined);
  console.log(JSON.stringify(summary));
}
