// FHIR write validation rules, transaction builder, Provenance stamping, and commit pipeline.
// All FHIR I/O routes through FhirStore (direct in-process PG on native engine; optional HTTP upstream fallback).
import { isDeepStrictEqual } from "node:util";
import { operationCoding, autoVersion as AUTO_VERSION, type Operation } from "../provenance";
import { pinsOf, preferenceId, pinResource } from "../preferenceModel";
import {
  COMMUNITY, CS_ISSUE_TYPE, CS_KIND, CS_RESOLUTION, CS_STATE, EXT, NS,
  SYS_FIELD_SET_KEY, SYS_ISSUE_KEY, SYS_SPACE_KEY, SYS_TRACKER_KEY, SYS_WORKFLOW_KEY, basicToTracker, groupToSpace, isSafeShortcutUrl,
  issueToTask, startState, addInvolved, commentPeople, preserveCommentCredit,
  involvedOf, taskToIssue, taskSpaceId, taskStatusOf, taskTrackerId, type Issue,
} from "../model";
import { adminGroup, administrators, authorityFor, permitted } from "../workflow/access";
import type { workflowServer } from "../workflow/server";
import { schedulePrefix, scheduleIdOf, sessionsOf, schedule, visitResponse, visitsOf } from "../wiki/quarters";
import { isArchivedForm } from "../forms/archive";
import { isCollection, collectionReferenceUrl } from "../forms/collection";
import { validateResponse } from "../forms/validateResponse";
import { answerRules, lifecycleProblem } from "../forms/responseLifecycle";
import { SDC, hasExpressions } from "../forms/sdc";
import { isPageSubmission, EXT_FORM, canonicalOf, spaceOf, isPublic, ownerOf, versionNumber } from "../forms/model";
import { extractIssue, readMapping, typeFromAnswer, formIssueRoute, type IssueMapping } from "../forms/extract";
import { requestDate, requestInput, completeRequest, isFillForm, requestedForm } from "../forms/requests";
import { VIA_TYPES, setVia } from "../agent/model";
import type { Agent, agentAuth } from "../agent/server";
import { verifyDocument } from "../wiki/structuredWrite";
import { formRoleOf, participationId, type FormRole } from "../connectathon/questionnaires";
import { protectedBallot } from "../ballot/model";
import { trackCancelled } from "../connectathon/directory";
import { TRACK_EVENT, TRACK_LEAD, eventPageOf, CAT_EXT_GROUP, spaceKindOf } from "../connectathon/model";
import { participationFromPage, trackTemplateId } from "../connectathon/pages";
import { isAttendanceResponse, attendanceCanonical, responseFor, attendanceOf, rollEntry, pageRolls, replaceRoll } from "../wiki/attendance-fhir";
import { EXT_PAGE, compositionToPage, draftIdOf, isDraft, isPageResource, pageTypeOf, withNarrative } from "../wiki/model";
import { LINEAGE_RE } from "../live/doc";
import { JSON_PATCH_TYPE, PatchConflict, PatchError, applyPatch, type Patch } from "../patch";
import { scanAll } from "../scan";
import { cacheWrites, type CacheWrite, type ReadCache } from "../readCache";
import type { binaryProxy } from "../binary/server";
import { stampNarrative } from "../narrative";
import { archivedAs, archiveRoot } from "../wiki/archive";
import { validateThread } from "../wiki/threads";
import { placed } from "../wiki/placement";
import { workflowCoordination } from "../workflow/coordination";
import { propsOf } from "../blocks/properties";
import { submittedPage, submissionError } from "../wiki/submission";
import { rosterId, rosterSpace, rosterFor, termsOf } from "../wiki/membership";
import type { NativeEngine } from "../engine/proxy";
import type { Live } from "../live/server";
import { Denied, type Principal } from "./auth";
import type { FhirStore } from "./fhirStore";

export interface Write {
  commentReceipt?: { operation: string; digest: string };
  createOnly?: boolean;
  fromRoll?: string;
  ballot?: true;
  method: "POST" | "PUT" | "DELETE";
  type: string;
  id?: string;
  resource?: any;
  ifMatch?: string;
  ifNoneExist?: string;
  fullUrl?: string;
  current?: any;
  patch?: Patch;
  restoreFrom?: string;
  publishing?: { contributors: string[]; draft: string };
  lineage?: string;
  coauthors?: string[];
  editing?: string;
  placing?: boolean;
  archiving?: boolean;
  transferring?: boolean;
  transition?: { coding: any; text: string; also: string; recorded?: string };
  creating?: boolean;
  importKey?: string;
  recording?: boolean;
  mapping?: boolean;
  remap?: { workflow: string; from: string; to: string };
  importer?: boolean;
  time?: string;
}

export interface Extra {
  resource?: any;
  request: {
    ifNoneMatch?: string;
    method: "POST" | "PUT" | "DELETE";
    url: string;
    ifMatch?: string;
    ifNoneExist?: string;
  };
  fullUrl?: string;
  activity: "CREATE" | "UPDATE" | "DELETE";
  counter?: string;
  indexOnly?: Write;
}

/** Most entries in one Bundle from a client. Each is checked, and most add a Provenance. Imports are not limited. */
export const MAX_BUNDLE_ENTRIES = 500;

const CS_WIKI_TYPE = `${NS}/CodeSystem/wiki`;
const MEMBER_ROLES = ["lead"];
export const kindOf = (b: any) =>
  b?.code?.coding?.find((c: any) => c.system === CS_KIND)?.code as string | undefined;
export const refId = (ref: string | undefined, type: string) =>
  ref?.startsWith(`${type}/`) ? ref.slice(type.length + 1).split("/")[0] : undefined;

const sortKeys = (v: any): any =>
  Array.isArray(v)
    ? v.map(sortKeys)
    : v && typeof v === "object"
      ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])]))
      : v;

function groupSettings(g: any): string {
  const { meta: _m, text: _t, id: _i, member: _mem, quantity: _q, ...rest } = g;
  rest.extension = (rest.extension || []).filter((e: any) => e.url !== EXT.spaceTracker);
  return JSON.stringify(sortKeys(rest));
}

const counterOf = (b: any) =>
  b?.extension?.find((e: any) => e.url === EXT.trackerCounter)?.valueInteger ?? 0;
const withCounter = (b: any, n: number) => ({
  ...b,
  extension: (b.extension || [])
    .filter((e: any) => e.url !== EXT.trackerCounter)
    .concat({ url: EXT.trackerCounter, valueInteger: n }),
});
const isTracker = (b: any) => kindOf(b) === "tracker";
const keyOfTask = (t: any) =>
  t?.identifier?.find((i: any) => i.system === SYS_ISSUE_KEY)?.value as string | undefined;

/** New accounts: keep only a display name and an optional GitHub login (for the avatar). */
export function sanitizePractitioner(body: any) {
  const rawName = String(body?.name?.[0]?.text ?? "");
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(rawName)) return;
  const name = rawName.trim().slice(0, 80);
  const login = String(
    body?.extension?.find((e: any) => e.url === EXT.githubLogin)?.valueString ?? "",
  )
    .trim()
    .replace(/^@/, "");
  if (!name) return;
  const okLogin = /^[A-Za-z0-9-]{1,39}$/.test(login) ? login : "";
  return {
    resourceType: "Practitioner",
    active: true,
    name: [{ text: name }],
    ...(okLogin
      ? {
          extension: [{ url: EXT.githubLogin, valueString: okLogin }],
          identifier: [{ system: "https://github.com", value: okLogin }],
          photo: [{ contentType: "image/png", url: `https://avatars.githubusercontent.com/${okLogin}?s=96` }],
        }
      : {}),
  };
}

/** "Task" or "Task/abc"; anything else (queries, operations, _history, absolute URLs) is refused. */
export function parseWriteUrl(method: string, url: string): Pick<Write, "type" | "id"> {
  const m = /^([A-Z][A-Za-z]+)(?:\/([A-Za-z0-9.-]{1,64}))?$/.exec(url);
  if (!m) {
    throw new Denied(
      403,
      url.includes("?")
        ? `Conditional and bulk requests (${method} ${url}) are not allowed; address one resource by id`
        : `${method} ${url} is not allowed in Stoke`,
    );
  }
  if (method === "POST" ? m[2] : !m[2]) {
    throw new Denied(
      403,
      method === "POST"
        ? `POST ${url} is not allowed; POST to ${m[1]} to create`
        : `${method} needs a resource id: ${m[1]}/<id>`,
    );
  }
  return { type: m[1], id: m[2] };
}

function patchOf(body: any, contentType: string | undefined, inBundle = false): Patch {
  if (inBundle && body?.resourceType === "Binary") {
    if (!/json-patch/.test(body.contentType ?? "")) {
      throw new Denied(415, `A PATCH entry's Binary must have contentType ${JSON_PATCH_TYPE}`, "not-supported");
    }
    let ops: any;
    try {
      ops = JSON.parse(Buffer.from(body.data ?? "", "base64").toString("utf8"));
    } catch {
      throw new Denied(400, "The PATCH entry's Binary.data is not base64 of a JSON Patch array", "invalid");
    }
    if (!Array.isArray(ops)) throw new Denied(400, "A JSON Patch is an array of operations", "invalid");
    return { format: "json-patch", ops };
  }
  if (Array.isArray(body)) {
    if (contentType && !/json-patch\+json|application\/json/.test(contentType)) {
      throw new Denied(415, `A JSON Patch needs Content-Type: ${JSON_PATCH_TYPE}`, "not-supported");
    }
    return { format: "json-patch", ops: body };
  }
  if (body?.resourceType === "Parameters") return { format: "fhirpath-patch", parameters: body };
  throw new Denied(
    415,
    `PATCH takes a JSON Patch (Content-Type: ${JSON_PATCH_TYPE}, an array of operations) or a FHIRPath Patch (a Parameters resource)${inBundle ? "; in a transaction the JSON Patch is a Binary" : ""}`,
    "not-supported",
  );
}

export interface WritePipelineDeps {
  store: FhirStore;
  native?: NativeEngine;
  cache: ReadCache;
  read: (path: string) => Promise<any>;
  readCached: (path: string, fresh?: boolean) => Promise<any>;
  primeCurrent: (resource: any) => void;
  updateViews: (changes: CacheWrite[]) => void;
  fhirResponse: (body: any, status: number, headers?: Headers) => Response;
  inTree: <T>(fn: () => Promise<T>) => Promise<T>;
  stampPage: (r: any, prior: any) => Promise<any>;
  getAgents: () => ReturnType<typeof agentAuth>;
  getWorkflows: () => ReturnType<typeof workflowServer>;
  getLive: () => Live;
  getBinary: () => ReturnType<typeof binaryProxy>;
}

export function createWritePipeline(d: WritePipelineDeps) {
  const workflowWrites = workflowCoordination();
  const pendingWrites = new Map<string, Promise<void>>();

  async function isWorkspaceAdmin(who: string | undefined): Promise<boolean> {
    if (!who) return false;
    if (d.native?.isOperator && (await d.native.isOperator(who))) return true;
    return administrators(await d.read("Group/" + adminGroup)).includes(who);
  }

  async function current(w: Write, fresh = false) {
    if (w.method === "POST") return undefined;
    return d.readCached(`${w.type}/${w.id}`, fresh);
  }

  async function versionsOf(url: string, version?: string) {
    const escape = (s: string) => s.replace(/[\\,$|]/g, "\\$&");
    const params = new URLSearchParams({ url: escape(url), _count: "100" });
    if (version) params.set("version", escape(version));
    const forms = await scanAll("Questionnaire?" + params, d.read);
    return forms.filter((q) => q.url === url && (!version || q.version === version));
  }

  async function resolveForm(canonical: string | undefined) {
    if (typeof canonical !== "string") return undefined;
    const [url, version, extra] = canonical.split("|");
    if (!url || version === "" || extra !== undefined) return undefined;
    const vs = await versionsOf(url, version);
    return vs.sort((a, b) => versionNumber(a) - versionNumber(b)).pop();
  }

  async function countResponses(canonical: string) {
    return (await d.read(`QuestionnaireResponse?questionnaire=${encodeURIComponent(canonical)}&_summary=count`))?.total ?? 0;
  }

  async function practitionerName(id: string) {
    const p = await d.read(`Practitioner/${id}?_elements=name`);
    return p?.name?.[0]?.text ?? id;
  }

  async function mintKey(trackerId: string, extra: Extra[], importKey?: string): Promise<string> {
    const prev = extra.find((x) => x.counter === trackerId);
    const b = prev?.resource ?? (await d.read(`Basic/${trackerId}`));
    if (!isTracker(b)) throw new Denied(422, `Basic/${trackerId} is not a tracker`, "invalid");
    const tr = basicToTracker(b);
    const given = importKey ? new RegExp(`^${tr.key}-(\\d{1,9})$`).exec(importKey) : undefined;
    if (importKey && !given) {
      throw new Denied(422, `${importKey} is not a key of tracker ${tr.key} (${tr.key}-<n>)`, "invalid");
    }
    const n = given ? Math.max(counterOf(b), Number(given[1])) : counterOf(b) + 1;
    if (given && n === counterOf(b) && !prev) return importKey!;
    if (prev) prev.resource = withCounter(prev.resource, n);
    else {
      extra.push({
        resource: withCounter(b, n),
        request: { method: "PUT", url: `Basic/${trackerId}`, ifMatch: `W/"${b.meta.versionId}"` },
        activity: "UPDATE",
        counter: trackerId,
      });
    }
    return given ? importKey! : `${tr.key}-${n}`;
  }

  const trackerFor = (t: any) => d.getWorkflows().trackerOfTask(t);

  async function closeRequests(
    qr: any,
    previous: any,
    qrRef: string,
    form: any,
    who: string | undefined,
    all: Write[],
    extra: Extra[],
  ) {
    const reqs = (qr.extension || []).filter((e: any) => e.url === EXT_FORM.request);
    if (reqs.length > 1) throw new Denied(422, "A response answers at most one form request", "invalid");
    for (const e of reqs) {
      const id = refId(e.valueReference?.reference, "Task");
      const t = id ? await d.read(`Task/${id}`) : undefined;
      if (!id || !t || !isFillForm(t)) {
        throw new Denied(
          422,
          `form-request must point at a form request (a fill-form Task); ${e.valueReference?.reference ?? "nothing"} is not one`,
          "invalid",
        );
      }
      if (t.owner?.reference !== "Practitioner/" + who) {
        throw new Denied(403, "Only the recipient may answer this request");
      }
      if (requestedForm(t) !== qr.questionnaire || canonicalOf(form) !== qr.questionnaire) {
        throw new Denied(422, "Answer the exact questionnaire version requested", "invalid");
      }
      if (previous && previous.status !== "in-progress") continue;
      if (["completed", "cancelled"].includes(t.status)) {
        throw new Denied(409, "This request is already closed", "conflict");
      }
      if (qr.status !== "completed") continue;
      if (all.some((w) => w.type === "Task" && w.id === id) || extra.some((x) => x.request.url === "Task/" + id)) {
        throw new Denied(409, "One completion per form request", "conflict");
      }
      extra.push({
        resource: completeRequest(t, await trackerFor(t), qrRef, who),
        request: { method: "PUT", url: `Task/${id}`, ifMatch: `W/"${t.meta.versionId}"` },
        activity: "UPDATE",
      });
    }
  }

  async function mappedIssueTarget(form: any, mapping: IssueMapping) {
    const scoped = !!d.native?.service;
    const groups = [];
    if (!scoped) {
      const groupId = spaceOf(form);
      if (mapping.space) {
        const result = await d.read(
          "Group?identifier=" + encodeURIComponent(SYS_SPACE_KEY + "|" + mapping.space) + "&_count=2",
        );
        for (const entry of result?.entry ?? []) groups.push(entry.resource);
      } else if (groupId) {
        const group = await d.read("Group/" + groupId);
        if (group) groups.push(group);
      }
    }
    const route = formIssueRoute(
      scoped,
      groups
        .filter((g) =>
          g?.identifier?.some((i: any) => i.system === SYS_SPACE_KEY && i.value && (!mapping.space || i.value === mapping.space)),
        )
        .map(groupToSpace),
    );
    if (!route.trackerId || !route.spaceId) {
      throw new Denied(422, route.error || "Invalid form destination", "invalid");
    }
    const tracker = await d.getWorkflows().loadTracker(route.trackerId);
    if (tracker.requiresPage) {
      throw new Denied(422, "This tracker requires a page. File issues from the page instead.", "invalid");
    }
    return { tracker, space: route.spaceId };
  }

  async function createIssueFrom(qr: any, qrRef: string, form: any, who: string | undefined, extra: Extra[]) {
    const m = readMapping(form);
    if (!m) return;
    const { tracker: tr, space } = await mappedIssueTarget(form, m);
    const x = extractIssue(form, qr, m)!;
    const issueKey = await mintKey(tr.id, extra);
    const now = new Date().toISOString();
    const type = typeFromAnswer(x.type, tr.types) ?? tr.types.find((t) => t.pickable)?.code ?? tr.types[0].code;
    const issue: Issue = {
      id: "",
      key: issueKey,
      tracker: tr.id,
      space,
      summary: x.summary,
      description: x.description,
      type,
      status: startState(tr),
      done: false,
      priority: x.priority ?? "urgent",
      labels: x.labels,
      fields: {},
      links: [],
      created: now,
      updated: now,
      reporter: who,
      modifiedBy: who,
    };
    const task = issueToTask(issue, tr);
    delete task.id;
    task.extension.push({
      url: EXT.link,
      extension: [
        { url: "type", valueCode: "relates to" },
        { url: "target", valueReference: { reference: qrRef } },
      ],
    });
    const taskUrl = `urn:uuid:${crypto.randomUUID()}`;
    extra.push({
      resource: task,
      fullUrl: taskUrl,
      request: {
        method: "POST",
        url: "Task",
        ifNoneExist: `identifier=${encodeURIComponent(`${SYS_ISSUE_KEY}|${issue.key}`)}`,
      },
      activity: "CREATE",
    });
    qr.extension = [
      ...(qr.extension || []).filter((e: any) => e.url !== EXT_FORM.responseIssue),
      { url: EXT_FORM.responseIssue, valueReference: { reference: taskUrl } },
    ];
  }

  async function stampRolls(w: Write, who: string, extra: Extra[]) {
    const c = w.resource;
    const draft = isDraft(c);
    const before = pageRolls(w.current, EXT_PAGE.markdown);
    const after = pageRolls(c, EXT_PAGE.markdown);
    const clean = (xs: any[]) =>
      xs.forEach((s) => {
        if (s.entry) {
          s.entry = s.entry.filter((e: any) => !rollEntry(e));
          if (!s.entry.length) delete s.entry;
        }
        if (s.section) clean(s.section);
      });
    clean(c.section ?? []);
    const remaining = new Set(before.filter((b) => b.ref));
    if (
      draft &&
      before.length &&
      !w.ifMatch &&
      before.map((b) => b.text).join("\n") !== after.map((a) => a.text).join("\n")
    ) {
      throw new Denied(428, "Use If-Match when changing attendance.", "required");
    }
    const matched: { prev: (typeof before)[number] | undefined; same: boolean }[] = after.map((a, i) => {
      if (w.fromRoll) {
        const prev = before[i];
        remaining.delete(prev);
        return { prev, same: false };
      }
      const same = [...remaining].find((b) => b.text === a.text);
      if (same) {
        remaining.delete(same);
        return { prev: same, same: true };
      }
      return { prev: undefined, same: false };
    });
    if (!w.fromRoll && draft && before.length === after.length) {
      for (let i = 0; i < after.length; i++) {
        if (matched[i].prev) continue;
        const pos = before[i];
        const prev = pos && remaining.has(pos) ? pos : [...remaining][0];
        if (prev) {
          remaining.delete(prev);
          matched[i] = { prev, same: false };
        }
      }
    }
    for (let i = 0; i < after.length; i++) {
      const a = after[i];
      const { prev, same } = matched[i];
      const id = prev ? prev.ref.split("/")[1] : "roll-" + crypto.randomUUID();
      const url = "QuestionnaireResponse/" + id;
      (a.section.entry ??= []).push({ reference: url });
      if (w.fromRoll || same) continue;
      const prior = prev && (await d.read(url));
      const subject = w.method === "POST" ? w.fullUrl : "Composition/" + w.id;
      if (prev && (!isAttendanceResponse(prior) || prior.subject?.reference !== subject || prior.status !== "in-progress")) {
        throw new Denied(409, "Reload the draft to review attendance.", "conflict");
      }
      const resource = {
        ...responseFor(a.block.attendance, id, draft),
        subject: { reference: subject },
        author: { reference: "Practitioner/" + who },
        authored: c.date,
      };
      extra.push({
        resource,
        request: {
          method: "PUT",
          url,
          ...(prior ? { ifMatch: 'W/"' + prior.meta.versionId + '"' } : { ifNoneMatch: "*" }),
        },
        activity: prior ? "UPDATE" : "CREATE",
      });
    }
  }

  async function involveInIssue(c: any, all: Write[], extra: Extra[]) {
    const about = String(c.partOf?.[0]?.reference ?? "");
    const people = commentPeople(c);
    if (!people.length || !(about.startsWith("Task/") || about.startsWith("urn:uuid:"))) return;
    const id = about.startsWith("Task/") ? about.slice(5).split("/")[0] : undefined;
    const written = all.find((x) => x.type === "Task" && x.resource && (id ? x.id === id : x.fullUrl === about));
    if (written) {
      addInvolved(written.resource, people);
      return;
    }
    if (!id) return;
    const queued = extra.find((x) => x.request.method === "PUT" && x.request.url === `Task/${id}` && x.resource);
    if (queued) {
      addInvolved(queued.resource, people);
      return;
    }
    const t = await d.readCached(`Task/${id}`, true);
    if (!t) return;
    const { meta, ...rest } = t;
    if (!addInvolved(rest, people)) return;
    extra.push({
      resource: rest,
      request: { method: "PUT", url: `Task/${id}`, ifMatch: `W/"${meta.versionId}"` },
      activity: "UPDATE",
      indexOnly: { type: "Task", method: "PUT", id, current: t },
    });
  }

  type Rule = (w: Write, who: string | undefined, all: Write[], extra: Extra[]) => void | Promise<void>;
  const { publication } = require("../analytics/server");

  const RULES: Record<string, Rule> = {
    async Library(w) {
      if (w.method !== "POST" || w.ifNoneExist) {
        throw new Denied(403, "Save a new report to keep existing shared links stable.");
      }
      try {
        w.resource = await publication(w.resource);
      } catch (e) {
        throw new Denied(422, (e as Error).message, "invalid");
      }
    },
    async Task(w, who, all, extra) {
      const r = w.resource;
      const cur = w.current;
      if (w.method === "DELETE" && !cur) return;
      const tr = await trackerFor(cur ?? r);
      if (cur && (tr.key === "FHIR" || tr.key === "CDA") && !w.importer) {
        const before = taskToIssue(cur);
        const after = r && taskToIssue(r);
        if (after && before.reporter !== after.reporter) {
          throw new Denied(403, "The original submitter cannot change.");
        }
        const typeCodings = (t: any) =>
          (t?.code?.coding ?? [])
            .filter((c: any) => c?.system === CS_ISSUE_TYPE)
            .map((c: any) => String(c?.code ?? ""));
        const afterTypes = r ? typeCodings(r) : [];
        if (afterTypes.length > 1) {
          throw new Denied(422, "An issue may have at most one issue-type coding.", "invalid");
        }
        const text =
          !after ||
          before.summary !== after.summary ||
          before.description !== after.description ||
          JSON.stringify(typeCodings(cur)) !== JSON.stringify(afterTypes);
        const assignment =
          after &&
          (before.space !== after.space ||
            before.assignee !== after.assignee ||
            JSON.stringify(before.fields.workgroup) !== JSON.stringify(after.fields.workgroup));
        if (text || assignment || w.remap) {
          const access = await authorityFor(before.space, d.read);
          if (
            (text && !permitted(access, who, after ? "edit-text" : "delete")) ||
            (assignment && !permitted(access, who, "assign-group")) ||
            (w.remap && !permitted(access, who, "transition"))
          ) {
            throw new Denied(
              403,
              "Only a co-chair of the responsible group or an issue administrator can change the submitted text, assignment or responsible group, move its status or delete this issue.",
            );
          }
        }
      }
      if (r && cur && !w.importer) {
        await d.getWorkflows().checkSpaceChange(cur, r, who, () => isWorkspaceAdmin(who));
      }
      if (r && cur && !w.transition && !w.remap) {
        d.getWorkflows().checkDirectEdit(cur, r, tr, Boolean(w.importer));
      }
      if (r && !cur && !w.creating) {
        throw new Denied(
          403,
          `Issues are created by their workflow's Create transition: POST Task/$create {tracker, space, questionnaireResponse} (the form is the transition's; GET Task/$populate?tracker=${tr.key}&space=<key> pre-fills it)`,
        );
      }
      if (r) {
        if (!cur && tr.requiresPage && !submittedPage(r)) {
          throw new Denied(422, "Choose the published page revision to submit with this issue.", "required");
        }
        const submissionProblem = await submissionError(r, cur, d.read);
        if (submissionProblem) throw new Denied(422, submissionProblem, "invalid");
        if (cur && taskTrackerId(r) !== tr.id) {
          throw new Denied(403, `An issue's tracker never changes (${keyOfTask(cur)} is in ${tr.key})`);
        }
        if (cur && keyOfTask(r) !== keyOfTask(cur)) {
          throw new Denied(403, `An issue's key never changes (${keyOfTask(cur)})`);
        }
        if (!cur) {
          if (keyOfTask(r) && !w.importKey) {
            throw new Denied(422, `Leave the issue key out of a new issue: the proxy assigns ${tr.key}-<n> from the tracker's counter`, "invalid");
          }
          if (w.importKey && !w.importer) throw new Denied(403, "Only the importer gives a new issue its key");
          r.identifier = [
            { system: SYS_ISSUE_KEY, value: await mintKey(tr.id, extra, w.importKey) },
            ...(r.identifier || []).filter((i: any) => i.system !== SYS_ISSUE_KEY),
          ];
        }
        const sid = taskSpaceId(r);
        const g = sid ? await d.readCached(`Group/${sid}`) : undefined;
        if (!g?.identifier?.some((i: any) => i.system === SYS_SPACE_KEY)) {
          throw new Denied(422, `An issue names the space that owns it: extension issue-space -> an existing space Group (got ${sid ? `Group/${sid}` : "none"})`, "invalid");
        }
        const code = (cc: any, sys: string) => cc?.coding?.find((c: any) => c.system === sys)?.code as string | undefined;
        const state = code(r.businessStatus, CS_STATE);
        if (!state || !tr.states.some((s) => s.code === state)) {
          throw new Denied(422, `Status ${state ?? "(none)"} is not a state of ${tr.key}'s workflow ${tr.workflowName} (${tr.states.map((s) => s.code).join(", ")}); businessStatus is a ${CS_STATE} code`, "invalid");
        }
        const resolution = code(r.statusReason, CS_RESOLUTION);
        if (resolution && !tr.resolutions.some((x) => x.code === resolution)) {
          throw new Denied(422, `Resolution ${resolution} is not one of workflow ${tr.workflowName}'s (${tr.resolutions.map((x) => x.code).join(", ")})`, "invalid");
        }
        const type = code(r.code, CS_ISSUE_TYPE);
        if (!type || !tr.types.some((x) => x.code === type)) {
          throw new Denied(422, `Type ${type ?? "(none)"} is not one of workflow ${tr.workflowName}'s (${tr.types.map((x) => x.code).join(", ")})`, "invalid");
        }
        const want = taskStatusOf({ status: state, resolution }, tr);
        if (r.status !== want) {
          throw new Denied(422, `Task.status must be ${want} for ${tr.key} state ${state}${resolution ? ` resolved ${resolution}` : ""} (got ${r.status})`, "invalid");
        }
        for (const e of (r.extension || []).filter((e: any) => e.url === EXT.issueField)) {
          const k = e.extension?.find((x: any) => x.url === "key")?.valueCode;
          if (!tr.fields.some((f) => f.key === k)) {
            throw new Denied(422, `${tr.key} has no field ${k ?? "(no key)"} (field set ${tr.fieldSetName}${tr.fields.length ? `: ${tr.fields.map((f) => f.key).join(", ")}` : ""})`, "invalid");
          }
        }
      }
      if (w.method === "DELETE") {
        const recs = ((await d.read(`QuestionnaireResponse?subject=Task/${w.id}&_elements=id,extension&_count=1000`))?.entry || [])
          .map((e: any) => e.resource)
          .filter((q: any) => q.extension?.some((e: any) => e.url === EXT.transitionRecord));
        for (const q of recs) extra.push({ request: { method: "DELETE", url: `QuestionnaireResponse/${q.id}` }, activity: "DELETE" });
        for (const l of (w.current?.extension || []).filter((e: any) => e.url === EXT.link)) {
          const qrId = refId(l.extension?.find((x: any) => x.url === "target")?.valueReference?.reference, "QuestionnaireResponse");
          const qr = qrId && !all.some((x) => x.type === "QuestionnaireResponse" && x.id === qrId) ? await d.read(`QuestionnaireResponse/${qrId}`) : undefined;
          if (!qr?.extension?.some((e: any) => e.url === EXT_FORM.responseIssue && e.valueReference?.reference === `Task/${w.id}`)) continue;
          const extension = qr.extension.filter((e: any) => e.url !== EXT_FORM.responseIssue);
          const { extension: _e, ...rest } = qr;
          extra.push({
            resource: extension.length ? { ...rest, extension } : rest,
            request: { method: "PUT", url: `QuestionnaireResponse/${qrId}`, ifMatch: `W/"${qr.meta.versionId}"` },
            activity: "UPDATE",
          });
        }
      }
      if (r) {
        const seen = new Set<string>();
        const keyOf = (e: any) =>
          e.url === EXT.label
            ? `l|${e.valueCoding?.code}`
            : e.url === EXT.link
              ? `k|${e.extension?.find((x: any) => x.url === "type")?.valueCode}|${e.extension?.find((x: any) => x.url === "target")?.valueReference?.reference}`
              : undefined;
        r.extension = (r.extension || []).filter((e: any) => {
          const k = e.url !== EXT.modifiedBy && keyOf(e);
          if (!k) return e.url !== EXT.modifiedBy;
          if (seen.has(k)) return false;
          seen.add(k);
          return true;
        });
        r.extension.push({ url: EXT.modifiedBy, valueReference: { reference: `Practitioner/${who}` } });
        addInvolved(r, [...involvedOf(cur), who]);
        r.lastModified = w.time ?? new Date().toISOString();
        if (w.time && !cur) r.authoredOn = r.executionPeriod.start = w.time;
      }
      if (r && isFillForm(r)) {
        if (!/^Practitioner\/[^/]+$/.test(r.owner?.reference ?? "")) {
          throw new Denied(422, "A form request (fill-form) needs owner = the Practitioner asked to fill it in", "invalid");
        }
        if (!(await resolveForm(requestedForm(r)))) {
          throw new Denied(422, `A form request (fill-form) needs input.valueCanonical = an existing form (got ${requestedForm(r) ?? "none"})`, "invalid");
        }
      }
    },
    async Communication(w, who, all, extra) {
      const r = w.resource;
      const cur = w.current;
      const sender = refId(cur?.sender?.reference, "Practitioner");
      if (cur && sender !== who) {
        const about = cur.partOf?.[0]?.reference as string | undefined;
        const targetDeleted = w.method === "DELETE" && about && all.some((x) => x.method === "DELETE" && `${x.type}/${x.id}` === about);
        if (!targetDeleted) {
          throw new Denied(403, `Only the author of a comment can ${w.method === "DELETE" ? "delete" : "edit"} it (Communication/${w.id} was sent by ${sender ?? "nobody"})`);
        }
      }
      if (r && !w.importer) preserveCommentCredit(r, cur);
      if (r) r.sender = { reference: `Practitioner/${who}` };
      if (r && w.method === "POST") r.sent = w.time ?? new Date().toISOString();
      if (r && w.method === "PUT" && cur?.sent) r.sent = cur.sent;
      if (r) {
        const problem = await validateThread(r, d.read, cur);
        if (problem) throw new Denied(422, problem, "invalid");
        await involveInIssue(r, all, extra);
      }
    },
    async Basic(w, who) {
      if (w.id?.startsWith("fc-") || [w.resource, w.current].some(isCollection)) {
        throw new Denied(403, "Save collections individually.");
      }
      if (w.id?.startsWith("cal-p-") || w.id === "calendar-directory") {
        throw new Denied(403, "Use the calendar service");
      }
      const r = w.resource;
      const cur = w.current;
      const kindCodings = (x: any) =>
        (x?.code?.coding || []).filter((c: any) => c?.system === CS_KIND && typeof c.code === "string");
      if (r && kindCodings(r).length !== 1) {
        throw new Denied(422, `Basic resource must have exactly one ${CS_KIND} coding`, "invalid");
      }
      const kinds = new Set([r, cur].filter(Boolean).map(kindOf));
      if (kinds.has("workspace-preferences")) {
        if (
          !who ||
          w.method !== "PUT" ||
          kinds.size !== 1 ||
          w.id !== (await preferenceId(who)) ||
          (cur && cur.author?.reference !== "Practitioner/" + who)
        ) {
          throw new Denied(403, "You can only update your own workspace preferences");
        }
        const pins = pinsOf(r);
        if (pins.length !== (r.extension?.length ?? 0) || pins.length > 250 || new Set(pins).size !== pins.length) {
          throw new Denied(422, "Use up to 250 distinct workspace pins", "invalid");
        }
        w.resource = pinResource(w.id, who, pins);
        return;
      }
      if (kinds.has("workflow") || kinds.has("field-set")) {
        if (kinds.size > 1) throw new Denied(403, "A workflow or field set cannot become another kind of Basic");
        if (!w.importer && !(await isWorkspaceAdmin(who))) {
          throw new Denied(403, "Only workspace or issue administrators can manage workflows and field sets");
        }
        return kinds.has("workflow")
          ? d.getWorkflows().workflowRule(w, Boolean(w.importer), who)
          : d.getWorkflows().fieldSetRule(w, Boolean(w.importer), who);
      }
      if (kinds.has("tracker")) {
        if (kinds.size > 1) throw new Denied(403, "A tracker cannot become another kind of Basic");
        if (!w.importer && !(await isWorkspaceAdmin(who))) {
          throw new Denied(403, "Only workspace or issue administrators can manage trackers");
        }
        const old = cur && basicToTracker(cur);
        if (w.method === "DELETE") {
          const n = (await d.read(`Task?tracker=Basic/${w.id}&_summary=count`))?.total ?? 0;
          if (n) throw new Denied(409, `Tracker ${old?.key} has ${n} issue${n === 1 ? "" : "s"}; it can't be deleted`, "conflict");
          return;
        }
        const tr = basicToTracker(r);
        if (old) {
          if (tr.key !== old.key) throw new Denied(403, `A tracker's key never changes (${old.key}): issue keys are made from it`);
          if (tr.counter !== old.counter) throw new Denied(403, "A tracker's counter is the proxy's: it moves only when an issue is created");
          if (tr.source !== old.source && !w.importer) throw new Denied(403, "A tracker's source (where it is mirrored from) is set by its import");
          if (old.source && !w.importer && (tr.workflow !== old.workflow || tr.fieldSet !== old.fieldSet)) {
            throw new Denied(403, "A mirrored tracker's workflow and field set are maintained by its import");
          }
        } else {
          if (!/^[A-Z][A-Z0-9]{1,9}$/.test(tr.key)) {
            throw new Denied(422, `A tracker key is 2-10 capital letters or digits, starting with a letter (got ${tr.key})`, "invalid");
          }
          if ((r.identifier || []).filter((i: any) => i.system === SYS_TRACKER_KEY).length !== 1) {
            throw new Denied(422, `A tracker has one identifier ${SYS_TRACKER_KEY}|<KEY>`, "invalid");
          }
          if ((await d.read(`Basic?identifier=${encodeURIComponent(`${SYS_TRACKER_KEY}|${tr.key}`)}&_summary=count`))?.total) {
            throw new Denied(409, `A tracker with key ${tr.key} already exists`, "duplicate");
          }
          if (tr.counter !== 0 && !w.importer) throw new Denied(422, "A new tracker starts at counter 0", "invalid");
          if (tr.source && !w.importer) throw new Denied(403, "Mirrored trackers (with a source) are created by their import");
        }
        await d.getWorkflows().trackerRefsRule(r, cur);
        return;
      }
      if (kinds.has("filter")) {
        if (kinds.size > 1) throw new Denied(403, "A saved filter cannot become another kind of Basic");
        if (
          r &&
          ((r.identifier || []).some((i: any) =>
            [SYS_TRACKER_KEY, SYS_WORKFLOW_KEY, SYS_FIELD_SET_KEY].includes(i?.system),
          ) ||
            (r.extension || []).some((e: any) =>
              [EXT.trackerWorkflow, EXT.trackerFieldSet, EXT.trackerCounter, EXT.trackerSource].includes(e?.url),
            ))
        ) {
          throw new Denied(403, "A saved filter cannot carry tracker, workflow, or field-set identifiers or extensions");
        }
        const author = refId(cur?.author?.reference, "Practitioner");
        if (cur && author !== who) {
          throw new Denied(403, `Only the owner of a saved filter can change it (it belongs to ${author ?? "nobody"})`);
        }
        if (r) r.author = { reference: `Practitioner/${who}` };
      } else if (!(kinds.size === 1 && kinds.has("sprint") && w.method === "DELETE")) {
        throw new Denied(403, `Basic resources must be a saved filter, a tracker, a workflow or a field set (code ${CS_KIND}|filter, |tracker, |workflow or |field-set); sprints were removed`);
      }
    },
    async Group(w, who) {
      const r = w.resource;
      const cur = w.current;
      if (w.id === adminGroup) throw new Denied(403, "Issue administrators are managed by the workspace operator.");
      const space = rosterSpace(r) ?? rosterSpace(cur);
      if (space || w.id?.startsWith("roster-")) {
        if (!space || !/^[A-Za-z0-9.-]{1,57}$/.test(space) || w.method !== "PUT" || w.id !== rosterId(space) || (cur && rosterSpace(cur) !== space)) {
          throw new Denied(403, "Update the group roster in place.");
        }
        if (!w.importer && (!who || !administrators(await d.read("Group/" + adminGroup)).includes(who))) {
          throw new Denied(403, "Only issue administrators can change terms that grant work group permissions.");
        }
        if (cur && !w.ifMatch) throw new Denied(428, "Supply the roster version in If-Match.", "required");
        if (!(await d.readCached("Group/" + space))?.identifier?.some((i: any) => i.system === SYS_SPACE_KEY)) {
          throw new Denied(422, "Unknown roster space.", "invalid");
        }
        let terms;
        try {
          terms = termsOf(r);
        } catch (e: any) {
          throw new Denied(422, e.message, "invalid");
        }
        const people = [...new Set(terms.map((t) => t.person))];
        for (let i = 0; i < people.length; i += 50) {
          const ids = people.slice(i, i + 50);
          const found = await d.read("Practitioner?_id=" + ids.join(",") + "&_elements=id&_count=50");
          if (ids.some((id) => !found?.entry?.some((e: any) => e.resource?.id === id))) {
            throw new Denied(422, "Unknown roster participant.", "invalid");
          }
        }
        w.resource = rosterFor(space, terms);
        w.createOnly = !cur;
        return;
      }
      const same = w.method === "PUT" && cur && r.type === cur.type && groupSettings(r) === groupSettings(cur);
      if (!same) throw new Denied(403, "Spaces are read-only, apart from their members and the trackers they use");
      if (!w.importer) {
        const curSpace = groupToSpace(cur);
        const isSpaceLead =
          Boolean(who) &&
          (curSpace.lead === who ||
            (cur.member || []).some(
              (m: any) =>
                m.entity?.reference === `Practitioner/${who}` &&
                (m.extension || []).some((e: any) => e.url === CAT_EXT_GROUP.memberRole && e.valueCode === "lead"),
            ));
        if (!isSpaceLead && !(await isWorkspaceAdmin(who))) {
          throw new Denied(403, "Only a space lead or administrator can change a space's members or trackers");
        }
      }
      const ids = groupToSpace(r).trackers;
      if ((r.extension || []).filter((e: any) => e.url === EXT.spaceTracker).length !== ids.length || new Set(ids).size !== ids.length) {
        throw new Denied(422, "space-tracker entries are distinct references to trackers (Basic/<id>)", "invalid");
      }
      for (const id of ids) {
        if (!groupToSpace(cur).trackers.includes(id) && !isTracker(await d.readCached(`Basic/${id}`))) {
          throw new Denied(422, `space-tracker Basic/${id} is not a tracker`, "invalid");
        }
      }
      const badMember = (m: any) =>
        !/^Practitioner\/[^/]+$/.test(m.entity?.reference ?? "") ||
        Object.keys(m).some((k) => k !== "entity" && k !== "extension") ||
        (m.extension || []).some(
          (e: any) => e.url !== CAT_EXT_GROUP.memberRole || !MEMBER_ROLES.includes(e.valueCode) || Object.keys(e).some((k) => k !== "url" && k !== "valueCode"),
        );
      if ((r.member || []).some(badMember)) {
        throw new Denied(403, `A space's members are Practitioner references, optionally with a member-role extension (${MEMBER_ROLES.join(", ")}), nothing else`);
      }
    },
    async Questionnaire(w, who) {
      const r = w.resource;
      const cur = w.current;
      if (w.id?.startsWith("wgm-") || [cur, r].some((q) => q?.url?.startsWith(schedulePrefix))) {
        if (!who || w.method !== "PUT" || !w.id?.startsWith("wgm-") || (cur && ownerOf(cur) !== who)) {
          throw new Denied(403, "Only the schedule owner can revise this roll.");
        }
        if (cur && !w.ifMatch) throw new Denied(428, "Supply the schedule version in If-Match.", "required");
        const group = spaceOf(r);
        let sessions;
        try {
          sessions = sessionsOf(r);
        } catch (e: any) {
          throw new Denied(422, e.message, "invalid");
        }
        if (!group || !(await d.readCached("Group/" + group))) throw new Denied(422, "Unknown work group.", "invalid");
        if (cur && (spaceOf(cur) !== group || sessionsOf(cur).some((old) => !sessions.some((s) => s.id === old.id)))) {
          throw new Denied(409, "Keep the group and existing session IDs so recorded attendance still resolves.", "conflict");
        }
        w.createOnly = !cur;
        w.resource = {
          ...schedule(w.id, group, r.title, sessions),
          extension: [{ url: EXT_FORM.owner, valueReference: { reference: "Practitioner/" + who } }],
          publisher: cur?.publisher ?? (await practitionerName(who)),
        };
        return;
      }
      if ([cur, r].some((q) => q?.url === attendanceCanonical.split("|")[0]) || w.id === "stoke-attendance-v1") {
        throw new Denied(403, "The attendance form is part of the workspace configuration.");
      }
      const role =
        (cur && formRoleOf(cur)) ||
        (r && formRoleOf(r)) ||
        (r?.url && (await versionsOf(r.url)).map(formRoleOf).find(Boolean));
      if (role) {
        throw new Denied(403, `Connectathon forms (${role}) are generated by scripts/import-connectathon.ts and can't be ${w.method === "DELETE" ? "deleted" : "changed"} here`);
      }
      if (cur && cur.status !== "draft" && r) {
        const structure = (q: any) => ({
          item: q.item, contained: q.contained, subjectType: q.subjectType, modifierExtension: q.modifierExtension,
          implicitRules: q.implicitRules, derivedFrom: q.derivedFrom, code: q.code,
          expressions: (q.extension ?? []).filter((e: any) => Object.values(SDC).includes(e.url)),
        });
        if (r.status === "draft" || !isDeepStrictEqual(structure(cur), structure(r))) {
          throw new Denied(403, "Published questions are immutable. Save a new version instead.");
        }
      }
      if (await d.getWorkflows().workflowFormRule(w, Boolean(w.importer), who)) {
        if (!w.importer && !(await isWorkspaceAdmin(who))) {
          throw new Denied(403, "Only workspace or issue administrators can manage workflow transition forms");
        }
        if (r && !cur && r.url && (await versionsOf(r.url)).some((v) => v.version === r.version)) {
          throw new Denied(409, `Version ${r.version ?? "(none)"} of ${r.url} already exists`, "conflict");
        }
        if (r) r.publisher = cur?.publisher ?? "Stoke";
        return;
      }
      const mapping = r?.status === "active" && readMapping(r);
      if (mapping) await mappedIssueTarget(r, mapping);
      if (cur) {
        const owner = ownerOf(cur);
        if (owner !== who) {
          throw new Denied(403, `Only the form's owner (${owner ?? "nobody"}) can ${w.method === "DELETE" ? "delete" : "change"} Questionnaire/${w.id}`);
        }
        if (w.method === "DELETE") {
          const only = (await versionsOf(cur.url)).length <= 1;
          const n = await countResponses(only ? cur.url : `${cur.url}|${cur.version}`);
          if (n) throw new Denied(409, `Questionnaire/${w.id} has ${n} response${n === 1 ? "" : "s"}; retire it instead of deleting it`, "conflict");
          return;
        }
        if (r.url !== cur.url) throw new Denied(403, `A form's url cannot change (${cur.url}); save a new version instead`);
        if (r.version !== cur.version) {
          throw new Denied(403, `A form's version cannot change in place (${cur.version}); a new version is a new Questionnaire with the same url`);
        }
        r.extension = [
          ...(r.extension || []).filter((e: any) => e.url !== EXT_FORM.owner),
          ...(cur.extension || []).filter((e: any) => e.url === EXT_FORM.owner),
        ];
        if (cur.publisher) r.publisher = cur.publisher;
        else delete r.publisher;
        return;
      }
      if (r.url) {
        const versions = await versionsOf(r.url);
        if (versions.length) {
          const owner = ownerOf([...versions].sort((a, b) => versionNumber(a) - versionNumber(b)).pop());
          if (owner !== who) throw new Denied(403, `Only the owner of ${r.url} (${owner ?? "nobody"}) can add a version of it`);
          if (versions.some((v) => v.version === r.version)) {
            throw new Denied(409, `Version ${r.version ?? "(none)"} of ${r.url} already exists`, "conflict");
          }
        }
      } else r.url = `${NS}/Questionnaire/${w.id ?? crypto.randomUUID()}`;
      r.extension = [
        ...(r.extension || []).filter((e: any) => e.url !== EXT_FORM.owner),
        { url: EXT_FORM.owner, valueReference: { reference: `Practitioner/${who}` } },
      ];
      r.publisher = await practitionerName(who!);
    },
    async Composition(w, who, all, extra) {
      const r = w.resource;
      const cur = w.current;
      const name = `Composition/${w.id ?? "(new)"}`;
      if (cur && !isPageResource(cur)) {
        throw new Denied(403, `${name} is not a wiki page; only pages, templates and their drafts can be written`);
      }
      if (w.method === "DELETE") {
        if (!cur || isDraft(cur)) return;
        const siblings = await scanAll(`Composition?parent-page=Composition/${w.id}&_elements=id,extension&_count=500`, d.read);
        const kids = siblings.filter(
          (c: any) =>
            !isDraft(c) &&
            c.extension?.some((e: any) => e.url === EXT_PAGE.parent && e.valueReference?.reference === `Composition/${w.id}`) &&
            !all.some((x) => x.method === "DELETE" && x.type === "Composition" && x.id === c.id),
        );
        if (kids.length) {
          throw new Denied(409, `${name} has ${kids.length} child page${kids.length === 1 ? "" : "s"} (${kids.map((k: any) => k.id).join(", ")}); move or delete them first`, "conflict");
        }
        return;
      }
      if (!isPageResource(r)) {
        throw new Denied(403, `A Composition here is a wiki page or template: type ${CS_WIKI_TYPE}|wiki-page or |wiki-template`);
      }
      const treePage = async (id: string) =>
        (w.transferring && all.find((x) => x.transferring && x.id === id)?.resource) || (await d.readCached("Composition/" + id));
      const subject = r.subject?.reference ?? "";
      if (cur && w.lineage && isDraft(cur) && subject !== cur.subject?.reference) {
        throw new Denied(409, "The page moved. Refresh the draft.", "conflict");
      }
      if (cur && !w.transferring && subject !== cur.subject?.reference) {
        throw new Denied(403, `A page's space (subject) cannot change (${cur.subject?.reference})`);
      }
      const g = /^Group\/[A-Za-z0-9.-]{1,64}$/.test(subject) ? await d.readCached(subject) : undefined;
      if (!g?.identifier?.some((i: any) => i.system === SYS_SPACE_KEY)) {
        throw new Denied(422, `A page's subject must be a space Group (got ${subject || "none"})`, "invalid");
      }
      const category = (c: any) =>
        JSON.stringify((c?.category || []).flatMap((cc: any) => (cc.coding || []).map((x: any) => `${x.system}|${x.code}`)).sort());
      const draft = isDraft(r);
      if (draft && archiveRoot(r)) r.category = archivedAs(r).category;
      if (cur) {
        if (isDraft(cur) !== draft) throw new Denied(403, "A draft cannot become a page, or a page a draft");
        if (pageTypeOf(cur) !== pageTypeOf(r)) throw new Denied(403, "A page's type (page or template) cannot change");
        if (!w.archiving && category(cur) !== category(r)) throw new Denied(403, "A page's category cannot change");
      }
      if (!draft && !w.archiving && !w.transferring && archiveRoot(cur)) {
        throw new Denied(409, "Restore this branch before changing its published pages.", "conflict");
      }
      const known = new Set<string>([`Practitioner/${who}`, ...(cur?.author || []).map((a: any) => a.reference)]);
      let page: any;
      if (draft) {
        if (w.method === "PUT" && cur && !w.ifMatch) {
          throw new Denied(409, "A shared draft already exists. Read and merge its latest version.", "conflict");
        }
        const pageRef = r.extension.find((e: any) => e.url === EXT_PAGE.draftOf)?.valueReference?.reference ?? "";
        if (cur && pageRef !== cur.extension?.find((e: any) => e.url === EXT_PAGE.draftOf)?.valueReference?.reference) {
          throw new Denied(403, "A draft's draft-of cannot change");
        }
        const pageId = refId(pageRef, "Composition");
        page = pageId ? await treePage(pageId) : undefined;
        if (!page || isDraft(page)) throw new Denied(422, `draft-of must point at a page (got ${pageRef || "nothing"})`, "invalid");
        if (w.id !== draftIdOf(page.id)) {
          throw new Denied(422, `The draft of Composition/${page.id} is Composition/${draftIdOf(page.id)}; write it with PUT`, "invalid");
        }
        if (w.lineage && page.subject?.reference !== subject) {
          throw new Denied(409, "The page moved. Refresh the draft.", "conflict");
        }
        if (page.subject?.reference !== subject || pageTypeOf(page) !== pageTypeOf(r) || category(archivedAs(page)) !== category(r)) {
          throw new Denied(422, "A draft has its page's space, type and category", "invalid");
        }
        if (r.status !== "preliminary") throw new Denied(422, "A draft's status is preliminary", "invalid");
        for (const a of page.author || []) known.add(a.reference);
      } else if (cur && !w.publishing && !w.editing) {
        throw new Denied(
          403,
          `A published page changes only by publishing its draft: PUT Composition/${draftIdOf(cur.id)} (draft-of Composition/${cur.id}), then POST Composition/${cur.id}/$publish`,
        );
      } else if (!cur) {
        if (w.id && /-draft$/i.test(w.id)) {
          throw new Denied(422, "Only draft Compositions (with a draft-of extension) may use a -draft ID", "invalid");
        }
        if (r.status !== "final" && !(r.status === "preliminary" && !r.section?.length)) {
          throw new Denied(422, "A new page must be final or a title-only preliminary page", "invalid");
        }
        if ((r.category || []).length) throw new Denied(403, "Home pages (category home) are created by scripts/import-connectathon.ts");
        const tpl = r.extension?.find((e: any) => e.url === EXT_PAGE.fromTemplate)?.valueUri;
        if (tpl && !/^Composition\/[A-Za-z0-9.-]{1,64}\/_history\/\d+$/.test(tpl)) {
          throw new Denied(422, `from-template is Composition/<id>/_history/<version> (got ${tpl})`, "invalid");
        }
      }
      if (!w.publishing && !w.placing) {
        const forged = [
          ...(r.author || []).map((a: any) => a.reference),
          ...(r.attester || []).map((a: any) => a.party?.reference),
        ].filter((x) => x && !known.has(x));
        if (forged.length) {
          throw new Denied(403, `author and attester are set by the server; ${forged.join(", ")} did not write this ${draft ? "draft" : "page"}`);
        }
      }
      const trackField = (e: any) => e.url === TRACK_EVENT || e.url === TRACK_LEAD;
      const trackMetadata = (x: any) => JSON.stringify((x?.extension ?? []).filter(trackField));
      if (trackMetadata(r) !== trackMetadata(draft ? page : cur)) {
        if (!draft || !cur || trackMetadata(r) !== trackMetadata(cur)) {
          throw new Denied(403, "Event and lead references are managed separately from page content");
        }
        r.extension = [...r.extension.filter((e: any) => !trackField(e)), ...(page.extension ?? []).filter(trackField)];
      }
      if (draft && w.lineage && !w.placing) {
        const canonical = compositionToPage(page);
        const next = placed(r, canonical);
        if (next.extension) r.extension = next.extension;
      }
      const parentRef = r.extension?.find((e: any) => e.url === EXT_PAGE.parent)?.valueReference?.reference;
      if (parentRef) {
        const self = draft ? page.id : w.id;
        let at = refId(parentRef, "Composition");
        for (let depth = 0; at; depth++) {
          if (at === self || depth > 50) throw new Denied(422, `parent-page ${parentRef} would make a cycle`, "invalid");
          const p = await treePage(at);
          if (!p || isDraft(p) || p.subject?.reference !== subject) {
            throw new Denied(422, `parent-page must be another page in the same space (got ${parentRef})`, "invalid");
          }
          if (
            archiveRoot(p) &&
            !draft &&
            !archiveRoot(r) &&
            !(w.transferring && r.status === "preliminary") &&
            !all.some((x) => x.archiving && x.id === at && !archiveRoot(x.resource))
          ) {
            throw new Denied(409, "Restore the archived parent first.", "conflict");
          }
          at = refId(p.extension?.find((e: any) => e.url === EXT_PAGE.parent)?.valueReference?.reference, "Composition");
        }
      }
      if (w.placing) {
        if (!cur) throw new Denied(409, "The page was removed while moving.", "conflict");
        return;
      }
      const now = new Date().toISOString();
      if (w.editing && !draft) {
        r.author = [...new Set([...(cur?.author || []).map((a: any) => a.reference), `Practitioner/${who}`])].map((reference) => ({ reference }));
        r.date = now;
        r.attester = [{ mode: "official", time: now, party: { reference: `Practitioner/${who}` } }];
      } else if (!w.publishing) {
        const prior = draft ? cur?.author || [] : [];
        w.coauthors = draft ? d.getLive().docs.contributorsOf(`Composition/${w.id}`).filter((c) => c !== who) : [];
        r.author = [
          ...new Set([
            ...prior.map((a: any) => a.reference),
            `Practitioner/${who}`,
            ...w.coauthors.map((c) => `Practitioner/${c}`),
          ]),
        ].map((reference) => ({ reference }));
        r.date = now;
        if (draft || r.status === "preliminary") delete r.attester;
        else r.attester = [{ mode: "official", time: now, party: { reference: `Practitioner/${who}` } }];
      }
      r.extension = (r.extension || []).filter((e: any) => e.url !== EXT_PAGE.lineage);
      if (draft && w.lineage) r.extension.push({ url: EXT_PAGE.lineage, valueString: w.lineage });
      if (!r.extension.length) delete r.extension;
      await stampRolls(w, who!, extra);
      try {
        await verifyDocument(r, page ?? cur, cur, d.readCached);
      } catch (e) {
        throw new Denied(422, (e as Error).message, "invalid");
      }
      Object.assign(r, withNarrative(r));
      const stamped = await d.stampPage(r, cur ?? page);
      for (const k of Object.keys(r)) delete r[k];
      Object.assign(r, stamped);
      if (w.publishing && cur.status === "preliminary" && pageTypeOf(r) === "wiki-page" && parentRef) {
        const eventId = refId(parentRef, "Composition");
        const source = r.extension?.find((e: any) => e.url === EXT_PAGE.fromTemplate)?.valueUri;
        if (eventId && source?.startsWith(`Composition/${trackTemplateId(eventId)}/_history/`)) {
          const event = await d.readCached(parentRef);
          const template = await d.read(source);
          if (
            template?.subject?.reference === subject &&
            pageTypeOf(template) === "wiki-template" &&
            template.status !== "preliminary" &&
            propsOf(event).some((p) => p.key === "connectathon-number")
          ) {
            r.extension.push({ url: TRACK_EVENT, valueReference: { reference: parentRef } });
          }
        }
      }
      const trackId = eventPageOf(r) ? w.id : category(r).includes('|home"') && spaceKindOf(g) === "track" ? g.id : undefined;
      if (w.publishing && trackId) {
        const url = `Questionnaire/${participationId(trackId)}`;
        const gen = participationFromPage(trackId, compositionToPage(r));
        if (eventPageOf(r) && !eventPageOf(cur)) {
          if (gen.id !== trackId + "-participation" || (await d.read(url))) {
            throw new Denied(409, "Track sign-up form identifier conflicts with another form", "conflict");
          }
          for (const context of gen.useContext ?? []) context.valueReference.reference = subject;
          extra.push({ resource: gen, request: { method: "PUT", url, ifNoneMatch: "*" }, activity: "CREATE" });
          return;
        }
        const q = await d.read(url);
        if (q && (JSON.stringify(q.item) !== JSON.stringify(gen.item) || q.title !== gen.title)) {
          const { meta: _m, ...rest } = q;
          extra.push({
            resource: { ...rest, title: gen.title, name: gen.name, description: gen.description, item: gen.item },
            request: { method: "PUT", url: `Questionnaire/${q.id}`, ifMatch: `W/"${q.meta.versionId}"` },
            activity: "UPDATE",
          });
        }
      }
    },
    async Binary(w, who) {
      if (w.method === "DELETE" && w.current?.contentType === "application/octet-stream") {
        throw new Denied(403, "Unused attachments are removed by the file sweeper.");
      }
      await d.getBinary().rule(w, who);
    },
    async DocumentReference(w, who) {
      if (w.method === "DELETE") {
        if (w.current?.author?.[0]?.reference !== "Practitioner/" + who) {
          throw new Denied(403, "Only the uploader can remove an attachment.");
        }
        return;
      }
      if (w.method !== "POST" || w.ifNoneExist) throw new Denied(403, "Upload a new attachment with POST.");
      const parent = w.resource.context?.related?.[0]?.reference;
      const a = w.resource.content?.[0]?.attachment;
      const id = typeof a?.url === "string" && a.url.match(/^\/fhir\/Binary\/([A-Za-z0-9.-]{1,64})$/)?.[1];
      if (!id || typeof parent !== "string" || !/^(Composition|Task)\/[A-Za-z0-9.-]{1,64}$/.test(parent)) {
        throw new Denied(422, "An attachment needs a local Binary and a page or issue.");
      }
      const file = await d.read("Binary/" + id);
      if (
        file?.contentType !== "application/octet-stream" ||
        file.securityContext?.reference !== parent ||
        !who ||
        !(await d.getBinary().isUploader(id, who, file.meta?.versionId))
      ) {
        throw new Denied(403, "Attach your own upload to its original page or issue.");
      }
      const title = String(a.title || "").trim();
      if (!title || title.length > 200 || /[\x00-\x1f\x7f/\\]/.test(title)) throw new Denied(422, "Invalid file name.");
      const contentType = /^[a-zA-Z0-9.+_-]+\/[a-zA-Z0-9.+_-]+$/.test(a.contentType)
        ? a.contentType
        : "application/octet-stream";
      w.resource = {
        resourceType: "DocumentReference",
        status: "current",
        date: new Date().toISOString(),
        author: [{ reference: "Practitioner/" + who }],
        context: { related: [{ reference: parent }] },
        content: [{ attachment: { title, url: a.url, contentType, size: Buffer.from(file.data, "base64").length } }],
      };
    },
    Subscription(w) {
      throw new Denied(
        403,
        `Subscriptions are created, changed and deleted one at a time (POST /fhir/Subscription, PUT or DELETE /fhir/Subscription/<id>), not inside a transaction (${w.method} Subscription${w.id ? `/${w.id}` : ""})`,
      );
    },
    async QuestionnaireResponse(w, who, all, extra) {
      const r = w.resource;
      const cur = w.current;
      if ([r, cur].some((q) => q?.extension?.some((e: any) => e.url === collectionReferenceUrl))) {
        throw new Denied(403, "Use the collection response action.");
      }
      if (isPageSubmission(r) || isPageSubmission(cur)) {
        if (d.native?.service) throw new Denied(403, "Submit page responses individually with their original page.");
        if (!who || !isPageSubmission(r) || (cur && (!isPageSubmission(cur) || cur.subject?.reference !== r.subject?.reference))) {
          throw new Denied(403, "The response needs its original page.");
        }
        const parent = r.subject?.reference;
        const page = /^Composition\/[A-Za-z0-9.-]{1,64}$/.test(parent) && (await d.read(parent));
        if (!isPageResource(page) || isDraft(page)) throw new Denied(404, "Page unavailable.");
      }
      if (w.id?.startsWith("visit-") || [cur, r].some((q) => q?.questionnaire?.startsWith(schedulePrefix))) {
        if (!who) throw new Denied(401, "Sign in to record attendance.", "login");
        if (
          w.method !== "PUT" ||
          !w.id?.startsWith("visit-") ||
          !r.questionnaire?.startsWith(schedulePrefix) ||
          (cur && (cur.questionnaire !== r.questionnaire || cur.subject?.reference !== r.subject?.reference))
        ) {
          throw new Denied(403, "Use the attendee’s response for this group and event.");
        }
        if (cur && !w.ifMatch) throw new Denied(428, "Supply the attendance version in If-Match.", "required");
        const person = refId(r.subject?.reference, "Practitioner");
        const scheduleId = scheduleIdOf(r.questionnaire);
        const form = scheduleId && (await d.readCached("Questionnaire/" + scheduleId));
        if (
          !person ||
          !/^[A-Za-z0-9.-]{1,64}$/.test(person) ||
          r.subject.reference !== "Practitioner/" + person ||
          !form ||
          form.status !== "active" ||
          canonicalOf(form) !== r.questionnaire ||
          r.status !== "in-progress" ||
          !(await d.readCached("Practitioner/" + person))
        ) {
          throw new Denied(422, "Choose a participant and active schedule version.", "invalid");
        }
        if (who !== person && ownerOf(form) !== who) {
          throw new Denied(403, "Only the attendee or schedule owner can record this attendance.");
        }
        let result;
        try {
          result = await visitResponse(form, person, visitsOf(form, r));
        } catch (e: any) {
          throw new Denied(422, e.message, "invalid");
        }
        if (w.id !== result.id) {
          throw new Denied(422, "Use QuestionnaireResponse/" + result.id + " for this attendee and schedule.", "invalid");
        }
        w.createOnly = !cur;
        w.resource = { ...result, author: { reference: "Practitioner/" + who }, authored: new Date().toISOString() };
        return;
      }
      if (
        isAttendanceResponse(cur) ||
        isAttendanceResponse(r) ||
        rollEntry({ reference: "QuestionnaireResponse/" + w.id }) ||
        r?.questionnaire?.split("|")[0] === attendanceCanonical.split("|")[0]
      ) {
        if (
          !who ||
          !isAttendanceResponse(cur) ||
          !isAttendanceResponse(r) ||
          cur.status !== "in-progress" ||
          r.status !== cur.status ||
          w.method !== "PUT" ||
          cur.subject?.reference !== r.subject?.reference
        ) {
          throw new Denied(403, "Only the active attendance response on a shared draft can be edited.");
        }
        if (!w.ifMatch) throw new Denied(428, "Use the attendance response version in If-Match.", "required");
        const subject = cur.subject.reference;
        const draft = await d.read(subject);
        if (!draft || !isDraft(draft) || all.some((x) => x.type === "Composition" && x.id === draft.id) || extra.some((x) => x.request.url === subject)) {
          throw new Denied(409, "Edit one attendance response per draft at a time.", "conflict");
        }
        let updated;
        try {
          updated = replaceRoll(draft, EXT_PAGE.markdown, r);
          w.resource = {
            ...responseFor(attendanceOf(r), w.id!, true),
            subject: cur.subject,
            author: { reference: "Practitioner/" + who },
            authored: new Date().toISOString(),
          };
        } catch (e) {
          throw new Denied(422, (e as Error).message, "invalid");
        }
        const ifMatch = 'W/"' + draft.meta.versionId + '"';
        const edit: Write = {
          type: "Composition",
          method: "PUT",
          current: draft,
          resource: updated,
          id: draft.id,
          ifMatch,
          fromRoll: "QuestionnaireResponse/" + w.id,
        };
        await RULES.Composition(edit, who, all, extra);
        extra.push({ resource: updated, request: { method: "PUT", url: subject, ifMatch }, activity: "UPDATE" });
        return;
      }
      const isRecord = (x: any) => x?.extension?.some((e: any) => e.url === EXT.transitionRecord);
      if (w.recording) {
        r.author = { reference: `Practitioner/${who}` };
        r.authored = w.time ?? new Date().toISOString();
        return;
      }
      if (isRecord(cur) || isRecord(r)) {
        throw new Denied(403, `A transition's record (QuestionnaireResponse with transition-record) is written by POST Task/<id>/$transition and never changed`);
      }
      const author = refId(cur?.author?.reference, "Practitioner");
      const form = await resolveForm(cur?.questionnaire ?? r?.questionnaire);
      if (form?.extension?.some((e: any) => e.url === EXT_FORM.workflow)) {
        throw new Denied(403, "Answer this form through its issue workflow.");
      }
      const role: FormRole | undefined = formRoleOf(form ?? {});
      if (
        !role &&
        !isPageSubmission(r) &&
        (r?.subject?.type === "Composition" || /(?:^|\/)Composition\//.test(r?.subject?.reference ?? ""))
      ) {
        throw new Denied(422, "Use a page submission identifier to answer this form on a page.");
      }
      if (role && !who) throw new Denied(401, `Responses to connectathon forms (${role}) need an account`, "login");
      if (w.method === "DELETE") {
        if (author && author === who) return;
        if (form && ownerOf(form) === who) return;
        throw new Denied(403, `Only the author of a response or the form's owner can delete it (QuestionnaireResponse/${w.id} is by ${author ?? cur?.author?.display ?? "nobody"})`);
      }
      if (cur) {
        if (!author || author !== who) {
          throw new Denied(403, `Only the author of a response can change it (QuestionnaireResponse/${w.id} is by ${author ?? cur.author?.display ?? "nobody"})`);
        }
        if (r.questionnaire !== cur.questionnaire) throw new Denied(403, "A response's form (questionnaire) cannot change");
        if (role && (r.subject?.reference ?? "") !== (cur.subject?.reference ?? "")) {
          throw new Denied(403, `A ${role} response's subject cannot change (${cur.subject?.reference ?? "none"})`);
        }
        const problem = lifecycleProblem(form, r, cur);
        if (problem) throw new Denied(403, problem.message);
        r.author = cur.author;
        r.extension = [
          ...(r.extension || []).filter((e: any) => e.url !== EXT_FORM.responseIssue),
          ...(cur.extension || []).filter((e: any) => e.url === EXT_FORM.responseIssue),
        ];
      } else {
        if (!form) throw new Denied(422, `The form ${r.questionnaire ?? "(no questionnaire)"} does not exist on this server`, "invalid");
        const problem = lifecycleProblem(form, r, null);
        if (problem) throw new Denied(403, problem.message);
        if (!who) {
          if (!isPublic(form)) {
            throw new Denied(401, `“${form.title ?? form.id}” is not public; choose an account (X-Stoke-Acting-As) to answer it`, "login");
          }
          if (r.status !== "completed") {
            throw new Denied(403, "Without an account a response can only be submitted (completed), not saved as a draft");
          }
          if (r.extension?.some((e: any) => e.url === EXT_FORM.request)) {
            throw new Denied(403, "A response to a form request needs an account");
          }
        }
        r.author = who ? { reference: `Practitioner/${who}` } : { display: "Anonymous" };
        r.extension = (r.extension || []).filter((e: any) => e.url !== EXT_FORM.responseIssue);
      }
      if (role === "participation") {
        const ref = r.subject?.reference ?? "";
        const id = refId(ref, "Composition") || refId(ref, "Group");
        if (!id || participationId(id) !== form.id || !(await d.readCached(ref)) || trackCancelled(await d.readCached(ref))) {
          throw new Denied(422, "Sign up on the track this form belongs to", "invalid");
        }
      }
      if (!r.extension.length) delete r.extension;
      r.authored = new Date().toISOString();
      const ref = w.method === "POST" ? w.fullUrl! : `QuestionnaireResponse/${w.id}`;
      const requestOf = (x: any) => x.extension?.find((e: any) => e.url === EXT_FORM.request)?.valueReference?.reference;
      if (cur && requestOf(r) !== requestOf(cur)) throw new Denied(403, "A response cannot switch requests");
      const submitted = r.status === "completed" && (!cur || cur.status === "in-progress");
      const rules = answerRules(r);
      if (rules !== "none") {
        if (!form) throw new Denied(422, "Form version unavailable", "invalid");
        const user = who && hasExpressions(form)
          ? await d.readCached("Practitioner/" + who) ?? { resourceType: "Practitioner", id: who }
          : [];
        try {
          const items = validateResponse(form, r, { user }, rules === "partial");
          if (items) r.item = items;
          else delete r.item;
        } catch (err) {
          throw new Denied(422, (err as Error).message, "invalid");
        }
      }
      if (form) await closeRequests(r, cur, ref, form, who, all, extra);
      if (submitted && !r.extension?.some((e: any) => e.url === EXT_FORM.responseIssue)) {
        await createIssueFrom(r, ref, form, who, extra);
      }
    },
  };

  async function checkIfNoneExist(w: Write) {
    const m = w.method === "POST" ? /^identifier=([^&]+)$/.exec(w.ifNoneExist ?? "") : null;
    let id = "";
    try {
      id = m ? decodeURIComponent(m[1]) : "";
    } catch {}
    const bar = id.indexOf("|");
    const own =
      bar > 0 &&
      [w.resource?.identifier].flat().some((i: any) => i?.system === id.slice(0, bar) && i?.value === id.slice(bar + 1));
    if (!own) {
      throw new Denied(
        403,
        `If-None-Exist is only identifier=<system>|<value>, naming an identifier of the resource being created (got ${w.ifNoneExist || "nothing"} on ${w.method} ${w.type})`,
      );
    }
    const found = await d.read(`${w.type}?identifier=${encodeURIComponent(id)}&_summary=count`);
    if (found?.total !== 0) throw new Denied(409, `${w.type} with identifier ${id} already exists`, "duplicate");
    w.ifNoneExist = `identifier=${encodeURIComponent(id)}`;
  }

  async function computeResult(w: Write) {
    const cur = w.current;
    if (!cur) throw new Denied(404, `${w.type}/${w.id} does not exist`, "not-found");
    const v = w.ifMatch?.match(/^W\/"(.*)"$/)?.[1] ?? w.ifMatch;
    if (v && cur.meta?.versionId !== v) {
      throw new Denied(409, `${w.type}/${w.id} has changed: version ${cur.meta?.versionId} is current, not ${v}`, "conflict");
    }
    let result: any;
    if (w.restoreFrom) {
      const old = await d.read(`${w.type}/${w.id}/_history/${w.restoreFrom}`);
      if (!old) throw new Denied(404, `${w.type}/${w.id} has no version ${w.restoreFrom}`, "not-found");
      result = old;
      if (w.type === "Task") result.lastModified = new Date().toISOString();
    } else {
      try {
        result = applyPatch(cur, w.patch!);
      } catch (e) {
        if (e instanceof PatchConflict) throw new Denied(409, `${w.type}/${w.id} has changed: ${e.message}`, "conflict", e.path);
        if (e instanceof PatchError) {
          throw new Denied(e.status, `${w.type}/${w.id}: the patch could not be applied: ${e.message}`, e.status === 400 ? "invalid" : "processing", e.path);
        }
        throw e;
      }
      if (result.resourceType !== w.type || result.id !== w.id) {
        throw new Denied(422, `A patch cannot change resourceType or id (${w.type}/${w.id})`, "processing");
      }
    }
    if (result.meta) {
      const { versionId: _v, lastUpdated: _l, source: _s, ...meta } = result.meta;
      if (Object.keys(meta).length) result.meta = meta;
      else delete result.meta;
    }
    w.resource = result;
    w.ifMatch = `W/"${cur.meta?.versionId}"`;
  }

  async function check(w: Write, who: string | undefined, all: Write[], extra: Extra[], agent: Agent | undefined) {
    const rule = RULES[w.type];
    const seatWrite = w.ballot && w.type === "PractitionerRole";
    if (!rule && !seatWrite) {
      throw new Denied(403, `${w.type} is read-only in Stoke (writable: ${Object.keys(RULES).join(", ")})`);
    }
    if (!who && !(w.type === "QuestionnaireResponse" && w.method === "POST")) {
      throw new Denied(401, "Choose an account (X-Stoke-Acting-As: <Practitioner id>) before making changes", "login");
    }
    if (w.patch || w.restoreFrom) await computeResult(w);
    if (w.method !== "DELETE") {
      if (w.resource?.resourceType !== w.type) {
        throw new Denied(400, `${w.method} ${w.type} needs a ${w.type} resource in the body`, "invalid");
      }
      if (w.method === "PUT" && w.resource.id !== w.id) {
        throw new Denied(400, `Resource id ${w.resource.id ?? "(missing)"} does not match ${w.type}/${w.id}`, "invalid");
      }
    }
    if (
      (w.type === "Questionnaire" || w.type === "QuestionnaireResponse") &&
      (isArchivedForm(w.current) || isArchivedForm(w.resource))
    ) {
      throw new Denied(403, "Imported ConfiForms questionnaires and responses are read-only.");
    }
    if (w.ifNoneExist != null) await checkIfNoneExist(w);
    const cur = w.current;
    const v = w.ifMatch?.match(/^W\/"(.*)"$/)?.[1] ?? w.ifMatch;
    if (v && cur && cur.meta?.versionId !== v) {
      throw new Denied(409, `${w.type}/${w.id} has changed: version ${cur.meta?.versionId} is current, not ${v}`, "conflict");
    }
    if (d.native && !cur && w.method === "PUT" && w.ifMatch === 'W/"0"') {
      w.createOnly = true;
      delete w.ifMatch;
    }
    if (d.native && !cur && w.method === "PUT" && !w.ifMatch && w.type === "Composition" && isDraft(w.resource)) {
      w.createOnly = true;
    }
    d.getAgents().guard(w);
    if (agent && !w.recording) await d.getAgents().checkScope(w, all, agent);
    if (w.type === "Task" || w.type === "Group" || w.type === "Basic") {
      const locations = (r: any) =>
        Array.isArray(r?.extension)
          ? r.extension.filter(
              (e: any) =>
                e?.url === COMMUNITY.homeUnit ||
                e?.url === COMMUNITY.relatedSpace ||
                e?.url === COMMUNITY.responsibleUnit,
            )
          : [];
      if (
        !isDeepStrictEqual(locations(cur), locations(w.resource)) ||
        (w.type === "Task" && cur && taskTrackerId(cur) && !taskSpaceId(cur))
      ) {
        throw new Denied(403, "Community placement requires an authorized tracker or space operation.");
      }
    }
    if (w.type === "Group" && Array.isArray(w.resource?.extension)) {
      for (const e of w.resource.extension) {
        if (e?.url !== EXT.spaceShortcut) continue;
        const u = e.extension?.find((x: any) => x?.url === "url")?.valueUrl ?? e.extension?.find((x: any) => x?.url === "url")?.valueString ?? "";
        if (!isSafeShortcutUrl(String(u))) {
          throw new Denied(422, "Space shortcuts must use an https://, http://, or site-relative / URL", "invalid");
        }
      }
    }
    if (seatWrite || w.type === "Basic" || w.type === "Questionnaire" || w.type === "QuestionnaireResponse") {
      if (w.ballot) {
        if (!w.ifMatch) w.createOnly = true;
        if (!w.ifMatch && cur) throw new Denied(409, "The ballot record already exists", "conflict");
        return;
      }
      const reservedBallotId =
        (w.type === "Basic" && w.id?.startsWith("ballot-")) ||
        (w.type === "Questionnaire" && w.id?.startsWith("ballot-")) ||
        (w.type === "QuestionnaireResponse" && (w.id?.startsWith("ballot-") || w.id?.endsWith("-close")));
      if (reservedBallotId || protectedBallot(cur) || protectedBallot(w.resource)) {
        throw new Denied(403, "Ballot changes require the ballot operation");
      }
    }
    await rule(w, who, all, extra);
  }

  function provenance(target: string, activity: Operation, p: Principal, w?: Write, also?: string) {
    const extension = [
      ...(w?.patch
        ? [
            {
              url: EXT.patch,
              extension: [
                { url: "format", valueCode: w.patch.format },
                {
                  url: "document",
                  valueString: JSON.stringify(w.patch.format === "json-patch" ? w.patch.ops : w.patch.parameters).slice(0, 100_000),
                },
              ],
            },
          ]
        : []),
      ...(w?.restoreFrom ? [{ url: EXT.restoredFrom, valueUri: `${w.type}/${w.id}/_history/${w.restoreFrom}` }] : []),
    ];
    return {
      resourceType: "Provenance",
      ...(extension.length ? { extension } : {}),
      meta: { extension: [{ url: AUTO_VERSION, valueString: "target" }] },
      target: [{ reference: target }, ...(also ? [{ reference: also }] : [])],
      recorded: w?.transition?.recorded ?? p.time ?? new Date().toISOString(),
      activity: w?.transition ? { coding: [w.transition.coding], text: w.transition.text } : { coding: [operationCoding(activity)] },
      ...(w?.transition
        ? {
            reason: [{ text: w.transition.text }],
            entity: [{ role: "source", what: { reference: w.transition.also, display: "the transition's form, as answered" } }],
          }
        : {}),
      ...(w?.remap ? { reason: [{ text: `Workflow ${w.remap.workflow} changed: ${w.remap.from} moved to ${w.remap.to}` }] } : {}),
      agent: [
        ...d.getAgents().provenanceAgents(p.practitioner, p.method, p.agent),
        ...[...(w?.publishing?.contributors ?? []), ...(w?.coauthors ?? [])]
          .filter((c) => c !== p.practitioner)
          .map((c) => ({
            type: {
              coding: [{ system: "http://terminology.hl7.org/CodeSystem/provenance-participant-type", code: "author", display: "Author" }],
            },
            who: { reference: `Practitioner/${c}` },
          })),
      ],
      ...(w?.publishing
        ? {
            entity: [
              {
                role: "source",
                what: d.native ? { reference: w.publishing.draft } : { display: `draft ${w.publishing.draft}` },
              },
            ],
          }
        : {}),
      ...(w?.editing ? { reason: [{ text: w.editing.slice(0, 500) }] } : {}),
      ...(w?.restoreFrom
        ? {
            entity: [
              { role: "source", what: { reference: `${w.type}/${w.id}/_history/${w.restoreFrom}`, display: `version ${w.restoreFrom}` } },
            ],
          }
        : {}),
    };
  }

  async function buildTransaction(writes: Write[], p: Principal, fresh = false) {
    const who = p.practitioner;
    const agent = p.agent;
    await Promise.all(
      writes.map(async (w) => {
        if (w.remap && w.current?.meta?.versionId && w.ifMatch === `W/"${w.current.meta.versionId}"`) return;
        w.current = await current(w, fresh || !!w.ballot);
      }),
    );
    for (const w of writes) if (w.method === "POST") w.fullUrl ??= `urn:uuid:${crypto.randomUUID()}`;
    const extra: Extra[] = [];
    for (const w of writes) {
      w.importer = p.method === "import";
      w.time = p.time;
    }
    for (const w of writes) await check(w, who, writes, extra, agent);
    const via = agent && { device: agent.device, label: agent.label };
    for (const r of [...writes.map((w) => w.resource), ...extra.filter((x) => !x.indexOnly).map((x) => x.resource)]) {
      if (r && VIA_TYPES.has(r.resourceType)) setVia(r, via);
      stampNarrative(r);
    }
    const entry: any[] = writes.map((w) => ({
      ...(w.fullUrl ? { fullUrl: w.fullUrl } : {}),
      ...(w.resource ? { resource: w.resource } : {}),
      request: {
        method: w.method,
        url: w.id ? `${w.type}/${w.id}` : w.type,
        ...(w.createOnly ? { ifNoneMatch: "*" } : {}),
        ...(w.ifMatch ? { ifMatch: w.ifMatch } : {}),
        ...(w.ifNoneExist ? { ifNoneExist: w.ifNoneExist } : {}),
      },
    }));
    for (const [k, w] of writes.entries()) {
      if (w.method === "DELETE") {
        if (d.native) {
          entry.push({ resource: provenance(entry[k].request.url, "DELETE", p, w), request: { method: "POST", url: "Provenance" } });
          continue;
        }
        const b = await d.read(`Provenance?target=${w.type}/${w.id}&_elements=id&_count=1000`);
        for (const e of b?.entry || []) entry.push({ request: { method: "DELETE", url: `Provenance/${e.resource.id}` } });
        continue;
      }
      if (w.method === "POST") entry[k].fullUrl ??= `urn:uuid:${crypto.randomUUID()}`;
      if (w.recording) continue;
      const target = w.method === "POST" ? entry[k].fullUrl : `${w.type}/${w.id}`;
      entry.push({
        resource: provenance(target, w.current ? "UPDATE" : "CREATE", p, w, w.transition?.also),
        request: { method: "POST", url: "Provenance" },
      });
    }
    for (const x of extra) {
      entry.splice(writes.length + extra.indexOf(x), 0, {
        ...(x.fullUrl ? { fullUrl: x.fullUrl } : {}),
        ...(x.resource ? { resource: x.resource } : {}),
        request: x.request,
      });
      if (x.activity !== "DELETE" || d.native) {
        entry.push({ resource: provenance(x.fullUrl ?? x.request.url, x.activity, p), request: { method: "POST", url: "Provenance" } });
      }
    }
    const checked = writes.concat(extra.flatMap((x) => (x.indexOnly ? [x.indexOnly] : [])));
    return {
      tx: { resourceType: "Bundle", type: "transaction", entry },
      checked,
      bumpsCounter: extra.some((x) => x.counter || x.indexOnly),
    };
  }

  async function commitChecked(writes: Write[], p: Principal, single: boolean, prefer?: string): Promise<Response> {
    const upload = single && writes[0]?.type === "Binary" && writes[0].method === "POST";
    const reply = upload ? "return=minimal" : single ? "return=representation" : prefer ?? "return=minimal";
    let r: Response, res: any, sent: any;
    let checked: Write[] = [];
    for (let tries = 0; ; tries++) {
      const { tx, bumpsCounter, checked: c } = await buildTransaction(structuredClone(writes), p, tries > 0);
      sent = tx;
      checked = c;
      const receipt = single && writes[0].commentReceipt;
      const ballotHdrs = d.native && writes[0]?.ballot ? d.native.ballotHeaders() : undefined;
      r =
        d.native?.service && p.agent?.scope.kind === "draft"
          ? await d.native.saveAgentDraft(p.agent, tx)
          : await d.store.transaction(tx, {
              prefer: reply,
              commentReceipt: receipt || undefined,
              ballotOwner: ballotHdrs?.["x-stoke-ballot-owner"],
            });
      res = await r.json();
      const conflict = r.status === 409 || (d.native && r.status === 412);
      if (conflict && (bumpsCounter || writes.some((w) => !w.ifMatch && (w.patch || w.restoreFrom))) && tries < 6) {
        await Bun.sleep(Math.random() * 40 * (tries + 1));
        continue;
      }
      break;
    }
    const headers = new Headers({ "content-type": "application/fhir+json" });
    if (r.status === 400 && /HAPI-1272/.test(JSON.stringify(res))) return d.fhirResponse(res, 409, headers);
    if (!r.ok) return d.fhirResponse(res, r.status, headers);
    if (!r.headers.has("x-stoke-replayed")) {
      const changes = cacheWrites(sent, res, checked);
      d.cache.wroteResources(changes);
      d.updateViews(changes);
      d.getLive().committed(sent, res, p);
      if (single) d.primeCurrent(res.entry?.[0]?.resource);
    }
    for (const w of writes) if (w.type === "Binary" && w.method === "DELETE") d.getBinary().expunge(w.id!);
    if (!single) {
      res.entry = res.entry?.slice(0, writes.length);
      return d.fhirResponse(res, 200, headers);
    }
    const e = res.entry[0];
    if (upload && !e.resource) {
      const created = /(?:^|\/)Binary\/([A-Za-z0-9.-]+)\/_history\/([^/?]+)/.exec(e.response?.location ?? "");
      if (created) {
        const { contentType, securityContext } = sent.entry[0].resource;
        e.resource = {
          resourceType: "Binary",
          id: created[1],
          contentType,
          securityContext,
          meta: { versionId: created[2], lastUpdated: e.response.lastModified },
        };
      }
    }
    if (e.resource?.resourceType === "Binary") delete e.resource.data;
    if (e.response?.location) headers.set("location", `${d.store.base}/${e.response.location}`);
    if (e.response?.etag) headers.set("etag", e.response.etag.startsWith("W/") ? e.response.etag : `W/"${e.response.etag}"`);
    if (e.response?.lastModified) headers.set("last-modified", new Date(e.response.lastModified).toUTCString());
    const body = e.resource ?? e.response?.outcome ?? null;
    const status = parseInt(e.response?.status) || 200;
    return d.fhirResponse(body, status === 204 && body ? 200 : status, headers);
  }

  async function sendChecked(writes: Write[], p: Principal, single: boolean, prefer?: string): Promise<Response> {
    const keys = new Set<string>();
    for (const w of writes) {
      if (w.method !== "POST" || !w.resource) continue;
      if (w.type === "Task") {
        const id = taskTrackerId(w.resource);
        if (id) keys.add("Basic/" + id);
      }
      if (w.type === "Communication") {
        const task = /^Task\/[A-Za-z0-9.-]+/.exec(w.resource.partOf?.[0]?.reference)?.[0];
        if (task) keys.add(task);
      }
    }
    if (!keys.size) return commitChecked(writes, p, single, prefer);
    const previous = Promise.all(Array.from(keys, (key) => pendingWrites.get(key)));
    let release!: () => void;
    const done = new Promise<void>((resolve) => { release = resolve; });
    for (const key of keys) pendingWrites.set(key, done);
    try {
      await previous;
      const commit = () => commitChecked(writes, p, single, prefer);
      return await (d.native ? d.native.coordinate(keys, commit) : commit());
    } finally {
      for (const key of keys) if (pendingWrites.get(key) === done) pendingWrites.delete(key);
      release();
    }
  }

  function send(writes: Write[], p: Principal, single: boolean, prefer?: string): Promise<Response> {
    const commit = () => sendChecked(writes, p, single, prefer);
    if (writes.some((w) => w.type === "Basic" && (!w.resource || ["tracker", "workflow", "field-set"].includes(kindOf(w.resource) ?? "")))) {
      return workflowWrites.definition(commit);
    }
    if (writes.some((w) => w.type === "Task" || w.type === "Communication")) {
      return workflowWrites.issue(commit);
    }
    return commit();
  }

  async function write(req: Request, path: string, json: any, p: Principal): Promise<Response> {
    const single = path !== "";
    let writes: Write[];
    if (!single) {
      if (req.method !== "POST" || json?.resourceType !== "Bundle") {
        throw new Denied(403, `${req.method} to the server base is not allowed`);
      }
      if (p.method !== "import" && Array.isArray(json.entry) && json.entry.length > MAX_BUNDLE_ENTRIES) {
        throw new Denied(413, `A Bundle is limited to ${MAX_BUNDLE_ENTRIES} entries (got ${json.entry.length}); split it into smaller ones`, "too-costly");
      }
      if (json.type !== "transaction") throw new Denied(400, "Only transaction Bundles are accepted", "invalid");
      writes = (json.entry || []).map((e: any) => {
        const method = e.request?.method;
        if (!["POST", "PUT", "DELETE", "PATCH"].includes(method)) {
          throw new Denied(403, `Transaction entries must be POST, PUT, PATCH or DELETE (got ${method ?? "none"})`);
        }
        if (/^Binary([/?]|$)/.test(e.request?.url ?? "")) {
          throw new Denied(403, "Images are uploaded one at a time (POST /fhir/Binary), not inside a transaction");
        }
        if (method === "PATCH") {
          return {
            method: "PUT",
            ...parseWriteUrl(method, e.request.url ?? ""),
            patch: patchOf(e.resource, e.resource?.resourceType === "Binary" ? e.resource.contentType : undefined, true),
            ifMatch: e.request.ifMatch,
          };
        }
        return {
          method,
          ...parseWriteUrl(method, e.request.url ?? ""),
          resource: e.resource,
          ifMatch: e.request.ifMatch,
          ifNoneExist: e.request.ifNoneExist,
          fullUrl: e.fullUrl,
        };
      });
    } else {
      if (!["POST", "PUT", "DELETE", "PATCH"].includes(req.method)) throw new Denied(405, `${req.method} is not supported`);
      const ifMatch = req.headers.get("if-match") ?? undefined;
      const lineage = req.headers.get("x-stoke-doc-lineage") ?? undefined;
      if (lineage && (req.method !== "PUT" || !LINEAGE_RE.test(lineage))) {
        throw new Denied(400, "X-Stoke-Doc-Lineage: <lineage> goes with PUT Composition/<page id>-draft (8-64 letters, digits, - or _)", "invalid");
      }
      if (req.method === "PATCH") {
        writes = [
          {
            method: "PUT",
            ...parseWriteUrl("PATCH", path),
            patch: patchOf(json, req.headers.get("content-type") ?? undefined),
            ifMatch,
          },
        ];
      } else {
        const method = req.method as Write["method"];
        const restoreFrom = req.headers.get("x-stoke-restore-from") ?? undefined;
        if (restoreFrom && (method !== "PUT" || !/^[0-9]{1,9}$/.test(restoreFrom))) {
          throw new Denied(400, "X-Stoke-Restore-From: <versionId> goes with PUT Type/id", "invalid");
        }
        writes = [
          {
            method,
            ...parseWriteUrl(method, path),
            resource: restoreFrom ? undefined : json,
            ifMatch,
            ifNoneExist: req.headers.get("if-none-exist") ?? undefined,
            restoreFrom,
            lineage,
          },
        ];
      }
    }
    const key = req.headers.get("idempotency-key");
    if (d.native && single && path === "Communication" && req.method === "POST" && key) {
      if (key.length > 255) throw new Denied(400, "Idempotency-Key is too long", "invalid");
      const digest = (input: unknown) => new Bun.CryptoHasher("sha256").update(JSON.stringify(input)).digest("hex");
      writes[0].commentReceipt = {
        operation: digest([p.practitioner, p.agent?.device, key]),
        digest: digest([json, writes[0].ifNoneExist]),
      };
    }
    const commit = () => send(writes, p, single, req.headers.get("prefer") ?? undefined);
    return writes.some((w) => w.type === "Composition" && (!w.lineage || !w.ifMatch)) ? d.inTree(commit) : commit();
  }

  async function requestForm(body: any, p: Principal) {
    const who = p.practitioner;
    if (!who) throw new Denied(401, "Choose an account first", "login");
    const { form, assignee, tracker = "REQUEST" } = body ?? {};
    let due: string | undefined;
    try {
      due = requestDate(body?.due);
    } catch (e) {
      throw new Denied(422, (e as Error).message, "invalid");
    }
    if (![form, assignee].every((x) => typeof x === "string" && /^[A-Za-z0-9.-]{1,64}$/.test(x) && !/^\.+$/.test(x))) {
      throw new Denied(422, "Provide the form and assignee ids", "invalid");
    }
    const q = await d.read("Questionnaire/" + form);
    if (!q || q.status !== "active" || formRoleOf(q) || q.extension?.some((e: any) => e.url === EXT_FORM.workflow)) {
      throw new Denied(422, "Choose an active standalone questionnaire", "invalid");
    }
    if (ownerOf(q) !== who) throw new Denied(403, "Only the form owner may request responses");
    const space = spaceOf(q);
    if (!space || !(await d.read("Practitioner/" + assignee))) {
      throw new Denied(422, "Choose a space and participant", "invalid");
    }
    const found = await d.read("Basic?identifier=" + encodeURIComponent(SYS_TRACKER_KEY + "|" + tracker));
    const id = found?.entry?.[0]?.resource?.id;
    if (!id) throw new Denied(422, "No request tracker", "invalid");
    const tr = await d.getWorkflows().loadTracker(id);
    if (!tr.types.some((t) => t.code === "fill-form")) {
      throw new Denied(422, "Tracker does not accept form requests", "invalid");
    }
    const now = new Date().toISOString();
    const resource = issueToTask(
      {
        id: "",
        key: "",
        tracker: id,
        space,
        summary: q.title || q.name || q.id,
        description: "Please complete the requested form.",
        type: "fill-form",
        status: startState(tr),
        done: false,
        priority: "routine",
        labels: [],
        fields: {},
        links: [],
        reporter: who,
        assignee,
        due,
        created: now,
        updated: now,
      },
      tr,
    );
    delete resource.id;
    resource.input = requestInput(canonicalOf(q));
    return send([{ type: "Task", method: "POST", creating: true, resource }], p, true);
  }

  return {
    writableTypes: Object.keys(RULES),
    workflowWrites,
    resolveForm,
    practitionerName,
    check,
    provenance,
    buildTransaction,
    sendChecked,
    send,
    write,
    requestForm,
  };
}

export type WritePipeline = ReturnType<typeof createWritePipeline>;
