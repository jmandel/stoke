// Install the verified site projection on the native engine.
// Existing archive heads must match exactly. Never mutate prior answers,
// infer deletions, move scopes, or generate workflow events on replay.
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { SQL } from "bun";
import { isIdentityScope } from "../../src/community/account";
import { eventPageOf, TRACK_EVENT, importSourceOf } from "../../src/connectathon/model";
import { checkStoredReferences, persistProjections, projectRevision } from "../../src/engine/commit";
import { requireGeneration } from "../../src/engine/generations";
import { collectionExtension, responseCollection } from "../../src/forms/collection";
import { isArchivedForm } from "../../src/forms/archive";
import { NS } from "../../src/model";
import { pageFormBlock, type PageFormBlock } from "../../src/wiki/pageForm";
import { archiveRoot } from "../../src/wiki/archive";
import { compositionToPage, sectionsToMarkdown, EXT_PAGE, withNarrative } from "../../src/wiki/model";
import { documentCollection, archiveCollection, checkBlocks, type ApprovedForms } from "./package";
import { buildSiteForms } from "./prepare";
import { assertSiteName } from "../../src/port/sitePolicy";

import { dataOn, promoteDocument, sourceDocument } from "../../src/wiki/structured";
import { histories, historicalPage, finishHistory, historyArchive, hasHistory } from "./history";
import { fhirSections } from "../../src/wiki/model";
import { TRACK_LIST } from "../../src/connectathon/pages";
import { propsOf, propExtension, typeProp, renamePropLabel, propKey, EXT_PROP } from "../../src/blocks/properties";
import { localizeSchedule, sessionLinks, reviewedTracks } from "./sessions";
import { proposalCollection, proposalTemplate } from "./proposals";
import { scheduleExtension, scheduleIds, scheduleLink, scheduleOn, scheduleUrl } from "../../src/connectathon/schedule";
import { restoreForms } from "./restore";

// A preview upgrade may only replace the exact pre-collection representation.
// The old synthetic subject must be the reviewed home. Preserve every answer,
// business identifier, timestamp and original author, even on an earlier v2 head.
export function legacyResponseMatches(prior: any, next: any, storage: number) {
  if (next.resourceType !== "QuestionnaireResponse") return false;
  const { extension, ...other } = next;
  return isDeepStrictEqual(prior, { ...other, subject: { reference: "Composition/cf-" + storage } });
}

export function verify(pkg: ApprovedForms) {
  const grants = new Map(pkg.collections.map((c) => [c.collection, c]));
  const pages = new Map(pkg.pages.map((p) => ["Composition/cf-" + p.page, p]));
  const forms = new Map<string, string>();
  const expected = new Map<string, ApprovedForms["resources"][number]>();
  const counts = new Map<string, number>();
  assert(pkg.format === 2 && grants.size === pkg.collections.length && pages.size === pkg.pages.length);
  for (const { resource: r, scope } of pkg.resources) {
    const key = r.resourceType + "/" + r.id;
    const basic = r.resourceType === "Basic";
    assert(
      !expected.has(key) && !r.meta && (basic ? /^cf-form-[0-9a-f]{32}$/.test(r.id) : /^cfm-[0-9a-f]{32}$/.test(r.id)),
      "Invalid archive resource",
    );
    expected.set(key, { resource: r, scope });
    if (r.resourceType === "Questionnaire") {
      assert(
        r.status === "retired" &&
          r.url.startsWith(NS + "/Questionnaire/cfm-") &&
          r.version &&
          pkg.collections.some((c) => c.form === r.id && c.scope === scope),
        "Unapproved form",
      );
      forms.set(r.id, r.url + "|" + r.version);
    }
  }
  const templates = new Map<string, { form: string; canonical: string }>();
  const targets = new Map<string, string>();
  const retired = new Map<string, any>();
  const documents = new Map<string, (typeof pkg.collections)[number]>();
  const replacements = new Map<number, Map<string, string>>();
  for (const c of grants.values()) {
    const q = expected.get("Questionnaire/" + c.form);
    const group = c.document && q && documentCollection(q.resource);
    const target = group?.id ?? c.collection;
    targets.set(c.collection, target);
    const basic = expected.get("Basic/" + target);
    assert(
      c.reviewer.trim() &&
        c.system === NS + "/identifier/" + c.collection &&
        c.pages.includes(c.storage) &&
        forms.has(c.form) &&
        c.scope &&
        c.scope !== "authority" &&
        !isIdentityScope(c.scope) &&
        q?.scope === c.scope &&
        basic?.scope === c.scope &&
        isDeepStrictEqual(basic.resource, group ?? archiveCollection(c.collection, c.storage, q.resource)) &&
        (c.access === "all-records-and-fields" || (c.access === "definition" && c.count === 0)),
      "Invalid grant or archive collection",
    );
    templates.set("Basic/" + c.collection, { form: c.form, canonical: forms.get(c.form)! });
    if (c.document) {
      assert(
        pkg.site &&
          group &&
          c.document.title.trim() &&
          c.scope === "public" &&
          c.pages.length === 1 &&
          /^cf-form-[0-9a-f]{32}$/.test(c.collection),
        "Invalid document grant",
      );
      retired.set("Basic/" + c.collection, archiveCollection(c.collection, c.storage, q!.resource));
      continue;
    }
    for (const page of c.pages)
      assert(
        pages.get("Composition/cf-" + page)?.anchors.some((a) => a.block.collection === "Basic/" + c.collection),
        "Missing placement",
      );
  }
  const approvedTargets = new Set(targets.values());
  const systems = new Map(pkg.collections.map((g) => [g.system, g]));
  for (const { resource: r, scope } of expected.values()) {
    if (r.resourceType === "Basic") assert(approvedTargets.has(r.id), "Extra collection");
    if (r.resourceType === "Questionnaire" || r.resourceType === "Basic") continue;
    const c = systems.get(r.identifier?.system);
    const target = c && targets.get(c.collection);
    assert(
      r.resourceType === "QuestionnaireResponse" &&
        c?.access === "all-records-and-fields" &&
        c.scope === scope &&
        forms.get(c.form) === r.questionnaire &&
        r.identifier?.system === c.system &&
        target &&
        isDeepStrictEqual(
          r.subject,
          c.document ? { reference: "Composition/cf-" + c.storage, display: c.document.title } : undefined,
        ) &&
        isDeepStrictEqual(r.extension, [collectionExtension(target)]) &&
        (pkg.site !== "stoke" || (!r.author && r.identifier.value === r.id)),
      "Unapproved response or inconsistent owner",
    );
    if (c.document) documents.set("QuestionnaireResponse/" + r.id, c);
    counts.set(c.collection, (counts.get(c.collection) ?? 0) + 1);
  }
  for (const c of grants.values()) assert((counts.get(c.collection) ?? 0) === c.count, "Wrong response count");
  // Build the exact upgrade from the previously installed page-local block.
  // Source identifiers still distinguish two answers on the same page.
  // Empty in-progress rows are retained as evidence, never linked as answers.
  const pending = new Map<string, string[]>();
  for (const [ref, c] of documents) {
    if (expected.get(ref)!.resource.status !== "in-progress") continue;
    documents.delete(ref);
    if (!pending.has(c.collection)) pending.set(c.collection, []);
    pending.get(c.collection)!.push(ref);
  }
  const remaining = new Set(documents.keys());
  for (const c of grants.values())
    if (c.document) {
      const key = "Composition/cf-" + c.storage;
      const blocks = pages
        .get(key)!
        .anchors.map((a) => a.block)
        .filter((b) =>
          b.response
            ? documents.get(b.response) === c
            : b.collection === "Basic/" + targets.get(c.collection) && b.view === "unavailable",
        );
      const incomplete = pending.get(c.collection) ?? [];
      const completed = c.count - incomplete.length;
      assert(
        blocks.length === Math.max(1, completed) && (!completed || blocks.every((b) => b.response)),
        "Missing document placement",
      );
      const preferred = c.document.preferred && "QuestionnaireResponse/" + c.document.preferred;
      assert(!preferred || blocks[0].response === preferred, "Missing preferred document");
      const old: PageFormBlock = {
        collection: "Basic/" + c.collection,
        view: c.access === "definition" ? "unavailable" : "answer",
        ...(preferred && { preferred }),
      };
      if (!replacements.has(c.storage)) replacements.set(c.storage, new Map());
      const edits = replacements.get(c.storage)!;
      const rendered = blocks.map(pageFormBlock).join("\n\n");
      edits.set(pageFormBlock(old), rendered);
      for (const [i, response] of incomplete.entries()) {
        edits.set(pageFormBlock({ view: "answer", response }), !completed && i === 0 ? rendered : " ");
      }
    }
  for (const { page, anchors } of pages.values()) {
    assert(anchors.length);
    for (const { block: b } of anchors) {
      if (b.response) {
        assert(
          documents.get(b.response)?.storage === page &&
            remaining.delete(b.response) &&
            b.view === "answer" &&
            !b.collection,
          "Misplaced document response",
        );
        continue;
      }
      assert(
        b.collection && b.collection.startsWith("Basic/cf-form-") && !b.response,
        "Expected archive collection placement",
      );
      const c = grants.get(b.collection.slice("Basic/".length));
      if (!c && pkg.site && b.view === "unavailable" && !b.preferred) continue;
      assert(
        c &&
          !c.document &&
          c.pages.includes(page) &&
          (["definition", "unavailable", "register"].includes(b.view) || c.access !== "definition") &&
          (!b.preferred || responseCollection(expected.get(b.preferred)?.resource) === c.collection),
        "Unapproved display",
      );
    }
  }
  assert(!remaining.size, "Unplaced response");
  // A page is a document only when one reviewed source instance owns one
  // complete answer there. Preferred is a display hint, never a merge rule.
  const promotions = new Map<string, { ref: string; q: any; qr: any }>();
  for (const [key, page] of pages) {
    const principal = page.anchors.filter((a) => a.block.view !== "history");
    const ref = principal.length === 1 && principal[0].block.response;
    if (!ref) continue;
    const grant = documents.get(ref)!;
    const qr = expected.get(ref)!.resource;
    if (grant.count !== 1 || !["completed", "amended"].includes(qr.status) || !qr.item?.length) continue;
    promotions.set(key, { ref, q: expected.get("Questionnaire/" + grant.form)!.resource, qr });
  }
  // Apply reviewed interpretations only after verifying the signed-off input.
  // Retain the exact previous Basic for an idempotent upgrade of existing sites.
  const previous = new Map<string, any>();
  function enrich(key: string, fn: (raw: any) => any) {
    const row = expected.get(key)!;
    previous.set(key, row.resource);
    expected.set(key, { ...row, resource: fn(row.resource) });
  }
  const history = histories(pkg, expected);
  for (const [key, h] of history) enrich(h.collection, (b) => historyArchive(b, key));
  const schedules = new Map<string, Set<string>>();
  const captures = new Map<string, string>();
  const tracks = new Map<string, { event: string; cancelled: boolean }>();
  const numbers = new Map<string, string>();
  for (const [id, mapping] of sessionLinks(pkg)) {
    const source = expected.get("Questionnaire/" + grants.get(id)!.form)!.resource;
    const active = pkg.site && proposalTemplate(source, mapping);
    if (active) expected.set("Questionnaire/" + active.id, { resource: active, scope: "public" });
    enrich("Basic/" + id, (b) =>
      active
        ? proposalCollection(b, active, mapping)
        : { ...b, extension: [...b.extension, scheduleExtension(mapping)] },
    );
    const capture = "cf-" + grants.get(id)!.storage;
    captures.set("Composition/" + mapping.event, capture);
    const review = reviewedTracks(grants.get(id)!.storage);
    numbers.set("Composition/" + mapping.event, review.number);
    for (const track of review.tracks) {
      const key = "Composition/" + track.id;
      assert(!tracks.has(key), "Track mapped twice: " + key);
      tracks.set(key, { event: "Composition/" + mapping.event, cancelled: track.cancelled });
    }
    for (const page of [capture, mapping.event]) {
      const key = "Composition/" + page;
      if (!schedules.has(key)) schedules.set(key, new Set());
      schedules.get(key)!.add(id);
    }
  }
  // Two different audiences used the same template on the very same page.
  for (const [id, role] of [
    ["cf-form-8c36a465704cd9b54042aed94c9a9b26", "reviewer"],
    ["cf-form-776f7f5f9d0841d22af80c04340414c8", "submitter"],
  ] as const) {
    const grant = grants.get(id);
    if (grant?.storage !== 46892595) continue;
    assert(
      expected.get("Questionnaire/" + grant.form)?.resource.url ===
        NS + "/Questionnaire/cfm-vocabulary-maintenance-registration",
    );
    enrich("Basic/" + id, (b) => ({
      ...b,
      extension: b.extension.map((e: any) =>
        e.url === NS + "/StructureDefinition/collection-title"
          ? { ...e, valueString: "Vocabulary " + role + " registration" }
          : e,
      ),
    }));
  }
  return {
    history,
    schedules,
    previous,
    captures,
    tracks,
    numbers,
    pages,
    expected,
    templates,
    grants,
    retired,
    replacements,
    systems,
    approvedTargets,
    promotions,
    site: pkg.site,
  };
}

// Validate the exact reviewed placement before replacing the single answer.
// A second import must never regenerate an edited document from the archive.
export function restorePage(c: any, page: ApprovedForms["pages"][number], plan: ReturnType<typeof verify>) {
  const doc = plan.promotions.get("Composition/" + c.id);
  const source = sourceDocument(c);
  if (source) {
    // Converting to freeform deliberately removes the working response. The
    // stable source reference still records that this import was applied.
    const working = dataOn(c);
    assert(
      doc?.ref === source && (!working || working.qr.questionnaire === doc.qr.questionnaire),
      "Unexpected document source on page " + page.page,
    );
    return;
  }
  const restored = restoreForms(c, page, plan.site ? plan.templates : undefined, plan.replacements.get(page.page));
  const candidate = restored ?? c;
  checkBlocks(sectionsToMarkdown(compositionToPage(candidate).sections), page);
  if (!doc) return restored;
  const next = promoteDocument(candidate, doc.q, doc.qr);
  assert(sourceDocument(next) === doc.ref, "Missing document source on page " + page.page);
  checkBlocks(sectionsToMarkdown(compositionToPage(next).sections), {
    ...page,
    anchors: page.anchors.filter((a) => a.block.response !== doc.ref),
  });
  delete next.meta;
  return next;
}

// Preserve the page and its original body. Properties are editorial fields,
// indexed just as they are when publishing through the page editor.
export function projectTrackPage(c: any, track?: { event: string; cancelled: boolean }, number?: string) {
  const next = structuredClone(c);
  const props = propsOf(c);
  let changed = false;
  if (track) {
    const event = eventPageOf(c);
    assert(!event || event === track.event, "Conflicting event for " + c.id);
    if (!event) {
      (next.extension ??= []).push({ url: TRACK_EVENT, valueReference: { reference: track.event } });
      changed = true;
    }
    // A track gets its schedules from its event, including future additions.
    if (scheduleIds(c).length) {
      next.extension = next.extension.filter((x: any) => x.url !== scheduleLink);
      changed = true;
    }
  }
  const sections = compositionToPage(c).sections;
  if (number) {
    const old = sections.findIndex((s) => s.title === "Tracks" && s.markdown === TRACK_LIST && !s.sections?.length);
    if (old >= 0) {
      next.section.splice(old, 1);
      changed = true;
    }
  }
  const property = number
    ? { key: "connectathon-number", label: "Connectathon number", value: number }
    : track?.cancelled
      ? { key: "track-status", label: "Track status", value: "Cancelled" }
      : undefined;
  const section = sections.find((s) => s.code === "properties");
  let content = section?.markdown ?? "";
  if (track && !dataOn(c)) {
    // Preserve the full source text. Only rename unambiguous labels, including
    // the exact truncated label produced by the Confluence table converter.
    const names: Record<string, string> = {
      "track-lead-s": "Leads",
      "track-lead": "Leads",
      "track-leads": "Leads",
      "track-kick-off-call": "Kickoff",
      "submitting-work-group-project-accelerator-affiliate-implemen": "Submitted by",
    };
    for (const p of props) {
      const name = names[p.key];
      if (!name || props.some((other) => other.key === propKey(name))) continue;
      const renamed = renamePropLabel(content, p.label, name);
      if (content === renamed) continue;
      content = renamed;
      next.extension = next.extension.map((e: any) =>
        e.url === EXT_PROP && e.extension.some((f: any) => f.url === "key" && f.valueCode === p.key)
          ? propExtension(typeProp({ label: name, type: "text" }, p.text))
          : e,
      );
    }
  }
  if (property && !props.some((p) => p.key === property.key)) {
    assert(!dataOn(c), "A structured page needs review before adding properties: " + c.id);
    content = [content, "- " + property.label + ": " + property.value].filter(Boolean).join("\n");
    (next.extension ??= []).push(propExtension(typeProp({ label: property.label, type: "text" }, property.value)));
  }
  if (content !== (section?.markdown ?? "")) {
    const projected = fhirSections([{ title: "Properties", code: "properties", markdown: content }])[0];
    const i = compositionToPage(next).sections.findIndex((s) => s.code === "properties");
    if (i === -1) (next.section ??= []).push(projected);
    else next.section[i] = projected;
    changed = true;
  }
  if (!changed) return;
  delete next.meta;
  return withNarrative(next);
}

export async function importForms(db: SQL, pkg: ApprovedForms, install = false, _upgrade = false) {
  const plan = verify(pkg);
  const { pages, expected, retired, systems, approvedTargets, promotions } = plan;
  return db.begin(
    install ? "isolation level serializable" : "isolation level repeatable read read only",
    async (tx) => {
      await requireGeneration(tx, install);
      await tx`set local row_security=off`;
      const updates = [];
      let promote = 0,
        saves = 0,
        linked = 0;
      const keysToRead = new Set([...pages.keys(), ...plan.schedules.keys(), ...plan.tracks.keys()]);
      const snapshots: ReturnType<typeof projectRevision>["revision"][] = [];
      if (keysToRead.size) {
        const rows = await tx`select r.key,r.scope,r.current_version,v.body,exists(
        select from resource d where d.key=r.key||'-draft' and not d.deleted) as draft
        from resource r join revision v on r.key=v.key and r.current_version=v.version
        where not r.deleted and r.key in ${tx([...keysToRead])} ${install ? tx`for update of r` : tx``}`;
        assert(rows.length === keysToRead.size, "Missing imported storage or display page");
        for (const row of rows) {
          const c = JSON.parse(row.body);
          const source = importSourceOf(c);
          const page = pages.get(row.key)!;
          const history = plan.history.get(row.key);
          if (history && hasHistory(c, history)) {
            assert(row.scope === "public");
            if (sourceDocument(c)) restorePage(c, page, plan);
            continue;
          }
          if (!page || sourceDocument(c)) {
            assert(row.scope === "public", "Unexpected document scope on " + row.key);
          } else {
            const markdown = sectionsToMarkdown(compositionToPage(c).sections);
            const url = source?.url;
            assert(
              !row.draft &&
                !archiveRoot(c) &&
                c.status === "final" &&
                !c.implicitRules &&
                !c.modifierExtension &&
                c.resourceType === "Composition" &&
                c.id === "cf-" + page.page &&
                source?.pageId === String(page.page) &&
                Date.parse(source.lastEdited ?? "") === Date.parse(c.date) &&
                c.author?.some((a: any) => a.reference === "Practitioner/u-importer") &&
                url?.startsWith("https://confluence.hl7.org/spaces/") &&
                url.endsWith("/pages/" + page.page) &&
                markdown.startsWith("<!-- Ported from Confluence " + url + " (version " + page.version + ",") &&
                pkg.collections.every(
                  (g) =>
                    !g.pages.includes(page.page) ||
                    g.scope === row.scope ||
                    (page.page !== g.storage && row.scope === "public"),
                ),
              "Source version, owner or scope mismatch on page " + page.page,
            );
          }
          let next = page ? restorePage(c, page, plan) : undefined;
          let version = Number(row.current_version);
          if (next && promotions.has(row.key)) promote++;
          if (history) {
            assert(!row.draft, "Finish active draft before installing history on " + row.key);
            next = finishHistory(next ?? c, history);
            for (const save of history.saves) {
              const past = historicalPage(c, history.q, save);
              const projection = projectRevision(past, ++version, row.scope);
              if (install) snapshots.push(projection.revision);
              saves++;
            }
          }
          const capture = plan.captures.get(row.key);
          if (capture && !dataOn(c)) {
            const event = structuredClone(next ?? c);
            let changed = false;
            function update(sections: any[]) {
              for (const section of sections) {
                const md = section.extension?.find((e: any) => e.url === EXT_PAGE.markdown);
                if (md?.valueMarkdown) {
                  const text = localizeSchedule(md.valueMarkdown, c.id, capture!);
                  if (text !== md.valueMarkdown) {
                    md.valueMarkdown = text;
                    changed = true;
                  }
                }
                update(section.section ?? []);
              }
            }
            update(event.section ?? []);
            if (changed) {
              assert(
                !row.draft && row.scope === "public" && !archiveRoot(c) && ["final", "amended"].includes(c.status),
              );
              delete event.meta;
              next = withNarrative(event);
            }
          }
          const track = plan.tracks.get(row.key);
          const number = plan.numbers.get(row.key);
          if (track || number) {
            const projected = projectTrackPage(next ?? c, track, number);
            if (projected) {
              assert(
                !row.draft && !archiveRoot(c) && ["final", "amended"].includes(c.status),
                "Review track page " + row.key,
              );
              next = projected;
            }
          }
          const ids = plan.schedules.get(row.key);
          if (ids) {
            const present = scheduleIds(c);
            const missing = [...ids].filter((id) => !present.includes(id));
            if (missing.length) {
              assert(
                !row.draft && row.scope === "public" && !archiveRoot(c) && ["final", "amended"].includes(c.status),
                "Check session schedule owner " + row.key,
              );
              next ??= structuredClone(c);
              delete next.meta;
              for (const id of missing)
                (next.extension ??= []).push({ url: scheduleLink, valueReference: { reference: "Basic/" + id } });
              linked++;
            }
          }
          if (next) updates.push({ kind: "Composition", ...projectRevision(next, version + 1, row.scope) });
        }
      }
      const fresh = new Map(expected);
      // Compare against the entire archived namespace, including unexpected
      // records left over from an earlier, wider grant. Require a clean build.
      for (const row of await tx`select r.key,r.scope,r.deleted,r.current_version,v.body from resource r
      join revision v on v.key=r.key and v.version=r.current_version
      where r.key like 'Basic/cf-form-%' or r.kind in ('Questionnaire','QuestionnaireResponse') and (r.key like 'Questionnaire/session-cf-%' or r.key like 'Questionnaire/cfm-%' or r.key like 'QuestionnaireResponse/cfm-%' or v.body like '%/Questionnaire/cfm-%' or v.body like '%/identifier/cf-form-%')`) {
        const r = row.body && JSON.parse(row.body);
        if (
          !fresh.has(row.key) &&
          !row.key.startsWith("Basic/cf-form-") &&
          !row.key.split("/")[1].startsWith("cfm-") &&
          !isArchivedForm(r)
        )
          continue;
        const oldCollection = retired.get(row.key);
        if (oldCollection) {
          if (row.deleted) continue;
          const { meta, ...old } = r;
          assert(row.scope === "public" && isDeepStrictEqual(old, oldCollection), "Changed page-local collection");
          updates.push({
            kind: "Basic",
            revision: {
              key: row.key,
              version: Number(row.current_version) + 1,
              scope: row.scope,
              recorded: new Date().toISOString(),
              body: null,
            },
            rows: [],
          });
          continue;
        }
        const wanted = fresh.get(row.key);
        assert(
          wanted && !row.deleted && (pkg.site || Number(row.current_version) === 1) && wanted.scope === row.scope && r,
          "Unapproved or conflicting archive head",
        );
        const { meta, ...body } = r;
        if (!isDeepStrictEqual(body, wanted.resource)) {
          // A closed capture may already have the first schedule directory.
          // Replace only verified, unchanged archive settings for that event.
          const before = plan.previous.get(row.key);
          const directory = before && scheduleOn(body);
          const plain =
            directory && directory.event === scheduleOn(wanted.resource)?.event
              ? { ...body, extension: body.extension.filter((e: any) => e.url !== scheduleUrl) }
              : body;
          // The first preview used an inline list of track codes. Advance the
          // pin and Questionnaire together only if nobody answered that version.
          if (
            wanted.resource.resourceType === "Questionnaire" &&
            body.version === "1" &&
            body.id.startsWith("session-cf-") &&
            body.url === wanted.resource.url &&
            wanted.resource.version === "2" &&
            body.item.find((i: any) => i.linkId === "tracks")?.type === "choice"
          ) {
            const withoutTrack = (r: any) => ({
              ...r,
              version: undefined,
              item: r.item.filter((i: any) => i.linkId !== "tracks"),
            });
            assert(isDeepStrictEqual(withoutTrack(body), withoutTrack(wanted.resource)), "Edited session template");
            const canonical = body.url + "|1";
            const [used] =
              await tx`select 1 from term t join resource r on r.key=t.key
                where t.code='questionnaire' and t.folded_digest=md5(lower(${canonical}::text))::uuid
                  and t.value=${canonical} and r.kind='QuestionnaireResponse' and not r.deleted limit 1`;
            assert(!used, "Preserve answered legacy proposal template before upgrading");
            updates.push({
              kind: "Questionnaire",
              ...projectRevision(wanted.resource, Number(row.current_version) + 1, row.scope),
            });
            fresh.delete(row.key);
            continue;
          }
          const newSchedule = scheduleOn(wanted.resource);
          const oldPin =
            directory &&
            newSchedule &&
            directory.event === newSchedule.event &&
            body.extension.some(
              (e: any) => e.valueCanonical === NS + "/Questionnaire/session-" + directory.event + "|1",
            );
          const upgraded = oldPin && {
            ...plain,
            extension: plain.extension.map((e: any) =>
              e.valueCanonical === NS + "/Questionnaire/session-" + directory.event + "|1"
                ? { ...e, valueCanonical: NS + "/Questionnaire/session-" + directory.event + "|2" }
                : e,
            ),
          };
          if (
            before &&
            (isDeepStrictEqual(plain, before) ||
              (newSchedule &&
                isDeepStrictEqual(upgraded || plain, {
                  ...wanted.resource,
                  extension: wanted.resource.extension.filter((e: any) => e.url !== scheduleUrl),
                })))
          ) {
            updates.push({
              kind: "Basic",
              ...projectRevision(wanted.resource, Number(row.current_version) + 1, row.scope),
            });
            fresh.delete(row.key);
            continue;
          }
          const g = systems.get(wanted.resource.identifier?.system);
          const { subject, ...answer } = wanted.resource;
          assert(
            pkg.site &&
              wanted.resource.resourceType === "QuestionnaireResponse" &&
              g &&
              (legacyResponseMatches(body, answer, g.storage) ||
                (g.document && isDeepStrictEqual(body, { ...answer, extension: [collectionExtension(g.collection)] }))),
            "Changed archive resource",
          );
          updates.push({
            kind: "QuestionnaireResponse",
            ...projectRevision(wanted.resource, Number(row.current_version) + 1, row.scope),
          });
        }
        fresh.delete(row.key);
      }
      const pending = [...fresh.values()];
      for (let i = 0; i < pending.length; i += 128) {
        const changes = pending
          .slice(i, i + 128)
          .map(({ resource, scope }) => ({ kind: resource.resourceType, ...projectRevision(resource, 1, scope) }));
        if (install) await persistProjections(tx, changes);
      }
      if (install) {
        // Only the current page is indexed. Prior saves share its key and scope.
        for (let i = 0; i < snapshots.length; i += 32) await tx`insert into revision ${tx(snapshots.slice(i, i + 32))}`;
        for (let i = 0; i < updates.length; i += 64) await persistProjections(tx, updates.slice(i, i + 64));
        const keys = new Map<string, string[]>();
        for (const [key, { scope }] of expected) {
          if (!keys.has(scope)) keys.set(scope, []);
          keys.get(scope)!.push(key);
        }
        for (const [scope, ids] of keys) await checkStoredReferences(tx, ids, scope);
      }
      return {
        pages: pages.size,
        documents: promotions.size,
        saves,
        linked,
        promote,
        collections: approvedTargets.size,
        resources: expected.size,
        create: fresh.size,
        update: updates.length,
      };
    },
  );
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  let mode: "--check" | "--install" | undefined;
  let site: string | undefined;
  let run: number | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--check" || arg === "--check-preview") mode = "--check";
    else if (arg === "--install" || arg === "--install-preview") mode = "--install";
    else if (arg === "--site") site = args[++i];
    else if (arg === "--run") {
      const value = args[++i];
      assert(value && /^[1-9]\d*$/.test(value), "Invalid ConfiForms run number");
      run = Number(value);
    } else if (!site && (arg === "woodear" || arg === "stoke")) site = arg;
    else throw Error("Usage: install.ts --site woodear|stoke [--check|--install] [--run N]");
  }
  const url = new URL(process.env.STOKE_ENGINE_REHEARSAL!);
  const preview = process.env.STOKE_DEMO === "1";
  assert(
    mode &&
      site &&
      url.hostname === "127.0.0.1" &&
      ["postgres:", "postgresql:"].includes(url.protocol) &&
      /^\/journey_[a-f0-9]{32}$/.test(url.pathname) &&
      !url.search &&
      !url.hash,
    "Usage: install.ts --site woodear|stoke [--check|--install] [--run N] with STOKE_ENGINE_REHEARSAL",
  );
  const targetSite = assertSiteName(site);
  const pkg = buildSiteForms(targetSite, { run });
  assert(
    pkg.site === targetSite &&
      pkg.pages.every((p) => p.replacement) &&
      pkg.collections.every((c) => c.scope === "public") &&
      (targetSite !== "stoke" ||
        pkg.resources.every(
          ({ resource: r }) =>
            r.resourceType !== "QuestionnaireResponse" || (!r.author && r.identifier.value === r.id),
        )),
    "Expected valid site ConfiForms projection with site redaction",
  );
  const db = new SQL(url.href, { max: 1, idleTimeout: 0 });
  try {
    console.log(JSON.stringify(await importForms(db, pkg, mode === "--install", preview)));
  } finally {
    await db.close();
  }
}
