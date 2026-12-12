// FHIR calls for forms. They go through the app's client (/fhir on the Stoke proxy, logged in
// the inspector, with the acting user).
//
// HAPI behaviour these calls rely on (HAPI FHIR 8.10, R4):
//  - QuestionnaireResponse?questionnaire=<url> matches responses to every version of the form
//    (questionnaire = url|1, url|2, or plain url); questionnaire=<url>|<version> matches one version.
//    A plain reference (questionnaire=Questionnaire/<id>) matches nothing, because responses hold canonicals.
//  - Questionnaire?url=<url> lists every version; &version=<v> picks one.
//  - QuestionnaireResponse/$validate resolves the questionnaire canonical on the same server: url|v
//    gets exactly that version, a plain url the latest. If it can't be resolved, it reports only an
//    information issue ("could not be resolved, so no validation can be performed") and passes.
//    Checked against the form: unknown linkIds, item order, answer type (valueString for an integer),
//    answers outside answerOption (with or without a system; no system adds a warning per answer),
//    required items (error when completed, warning when in-progress), required only while enabled,
//    answers to disabled items (enableWhen), several answers / instances on non-repeating items,
//    maxLength, and malformed values (e.g. a uri with spaces).
//    HAPI caches the Questionnaire it validates against for about 4 minutes, so right after a form
//    is edited in place $validate may still check against the previous content.
//  - There is no search parameter for useContext.valueReference (R4 `context` is a token on
//    valueCodeableConcept), so forms are filtered by space here, in the browser.

import { FhirError, fhir } from "../fhir";
import { NS } from "../model";
import {
  canonicalOf, computerName, setExtension, slug, versionNumber, withSpace, EXT_FORM,
  type Questionnaire, type QuestionnaireResponse,
} from "./model";

const req = <T = any>(method: string, path: string, body?: any, headers: Record<string, string> = {}) => fhir<T>(method, path, body, headers);

async function searchAll<T = any>(path: string): Promise<T[]> {
  const out: T[] = [];
  let b = await req("GET", path);
  for (;;) {
    for (const e of b.entry || []) if (e.search?.mode !== "include") out.push(e.resource);
    const next = b.link?.find((l: any) => l.relation === "next")?.url;
    if (!next) break;
    b = await req("GET", next.replace(/^.*?\/fhir\/?/, ""));
  }
  return out;
}
const ifMatch = (r: any): Record<string, string> => (r.meta?.versionId ? { "if-match": `W/"${r.meta.versionId}"` } : {});
const enc = encodeURIComponent;

// ---------- forms ----------
const byVersion = (a: Questionnaire, b: Questionnaire) => versionNumber(a) - versionNumber(b);

/** The current version of every form (optionally only those in one space), most recently changed first. */
export async function listForms(opts: { space?: string; status?: Questionnaire["status"][] } = {}): Promise<Questionnaire[]> {
  // A space's forms by their useContext (the `space` SearchParameter), not every form on the server.
  const all = await searchAll<Questionnaire>(`Questionnaire?${opts.space ? `space=Group/${opts.space}&` : ""}_count=200&_sort=-_lastUpdated&_elements=url,version,name,title,status,useContext,extension,publisher,date,description,meta`);
  const latest = new Map<string, Questionnaire>();
  for (const q of all) {
    const k = q.url ?? `id:${q.id}`;
    const have = latest.get(k);
    if (!have || versionNumber(q) > versionNumber(have)) latest.set(k, q);
  }
  return [...latest.values()]
    .filter((q) => !opts.space || q.useContext?.some((u: any) => u.valueReference?.reference === `Group/${opts.space}`))
    .filter((q) => !opts.status || opts.status.includes(q.status))
    .sort((a, b) => (b.meta?.lastUpdated ?? "").localeCompare(a.meta?.lastUpdated ?? ""));
}

export const getForm = (id: string) => req<Questionnaire>("GET", `Questionnaire/${id}`);

/** All versions of a form, oldest first. */
export async function formVersions(url: string): Promise<Questionnaire[]> {
  return (await searchAll<Questionnaire>(`Questionnaire?url=${enc(url)}&_count=100`)).sort(byVersion);
}

/** The form a response points at: url|version exactly, or the latest version for a plain url. */
export async function resolveForm(canonical: string): Promise<Questionnaire | undefined> {
  const [url, version] = canonical.split("|");
  const qs = await searchAll<Questionnaire>(`Questionnaire?url=${enc(url)}${version ? `&version=${enc(version)}` : ""}&_count=100`);
  return qs.sort(byVersion).pop();
}

export interface NewForm { title: string; description?: string; space?: string; owner?: string; ownerName?: string; public?: boolean; item?: Questionnaire["item"] }
/** A new draft form (version 1), with a readable id made from its title. */
export async function createForm(f: NewForm): Promise<Questionnaire> {
  const id = `${slug(f.title, 40) || "form"}-${Math.random().toString(36).slice(2, 6)}`;
  let q: Questionnaire = {
    resourceType: "Questionnaire", id, url: `${NS}/Questionnaire/${id}`, version: "1", name: computerName(f.title), title: f.title,
    status: "draft", date: new Date().toISOString(), ...(f.ownerName ? { publisher: f.ownerName } : {}),
    ...(f.description ? { description: f.description } : {}), item: f.item ?? [],
  };
  q = withSpace(q, f.space);
  if (f.owner) q = setExtension(q, EXT_FORM.owner, { valueReference: { reference: `Practitioner/${f.owner}` } });
  if (f.public) q = setExtension(q, EXT_FORM.public, { valueBoolean: true });
  return req("PUT", `Questionnaire/${id}`, clean(q));
}

/** Drop empty arrays and empty strings that FHIR does not allow. */
export function clean<T>(r: T): T {
  const walk = (v: any): any => {
    if (Array.isArray(v)) { const a = v.map(walk).filter((x) => x !== undefined); return a.length ? a : undefined; }
    if (v && typeof v === "object") {
      const o: any = {};
      for (const [k, x] of Object.entries(v)) { const w = walk(x); if (w !== undefined) o[k] = w; }
      return Object.keys(o).length ? o : undefined;
    }
    return v === "" || v === null ? undefined : v;
  };
  return walk(r);
}

export interface SaveResult { form: Questionnaire; newVersion: boolean; previous?: Questionnaire }
/**
 * Save an edited form. A draft, or an active form nobody has answered yet, is updated in place.
 * An active form with responses becomes a new version (a new Questionnaire with the same url and
 * version + 1), and the old version is retired in the same transaction, so existing responses keep
 * pointing at exactly the questions they answered.
 */
export async function saveForm(q: Questionnaire): Promise<SaveResult> {
  const body = clean({ ...q, date: new Date().toISOString() });
  if (q.status === "draft" || !(await countResponses(canonicalOf(q)))) {
    return { form: await req("PUT", `Questionnaire/${q.id}`, body, ifMatch(q)), newVersion: false };
  }
  const versions = await formVersions(q.url!);
  const n = Math.max(...versions.map(versionNumber), versionNumber(q)) + 1;
  const baseId = q.url!.split("/").pop()!;
  const id = `${baseId}-v${n}`.slice(0, 64);
  const { meta: _m, ...rest } = body;
  const next: Questionnaire = { ...rest, id, version: String(n), status: "active" };
  const old = await getForm(q.id!);
  const retired = { ...old, status: "retired" as const };
  const res = await req("POST", "", {
    resourceType: "Bundle", type: "transaction",
    entry: [
      { resource: retired, request: { method: "PUT", url: `Questionnaire/${old.id}`, ifMatch: `W/"${old.meta.versionId}"` } },
      { resource: next, request: { method: "PUT", url: `Questionnaire/${id}` } },
    ],
  }, { prefer: "return=representation" });
  const form = res.entry?.[1]?.resource ?? (await getForm(id));
  return { form, newVersion: true, previous: res.entry?.[0]?.resource };
}

/** Publish (active), retire or reopen a form. */
export async function setFormStatus(q: Questionnaire, status: Questionnaire["status"]): Promise<Questionnaire> {
  return req("PUT", `Questionnaire/${q.id}`, clean({ ...q, status, date: new Date().toISOString() }), ifMatch(q));
}

/** Delete a form version that has no responses (drafts). */
export async function deleteForm(q: Questionnaire) {
  if (await countResponses(canonicalOf(q))) throw new Error("This form has responses; retire it instead");
  await req("DELETE", `Questionnaire/${q.id}`);
}

export const validateForm = (q: Questionnaire) => req("POST", "Questionnaire/$validate", clean(q));

// ---------- responses ----------
/** Number of responses to a form: `url` for every version, `url|version` for one. */
export async function countResponses(canonical: string, status?: QuestionnaireResponse["status"][]): Promise<number> {
  const b = await req("GET", `QuestionnaireResponse?questionnaire=${enc(canonical)}${status ? `&status=${status.join(",")}` : ""}&_summary=count`);
  return b.total ?? 0;
}

/** Responses to a form (every version for a plain url), newest first. */
export function listResponses(canonical: string, opts: { status?: QuestionnaireResponse["status"][]; author?: string } = {}): Promise<QuestionnaireResponse[]> {
  const q = [
    `questionnaire=${enc(canonical)}`,
    ...(opts.status ? [`status=${opts.status.join(",")}`] : []),
    ...(opts.author ? [`author=Practitioner/${enc(opts.author)}`] : []),
    "_sort=-authored", "_count=200",
  ];
  return searchAll(`QuestionnaireResponse?${q.join("&")}`);
}

export const getResponse = (id: string) => req<QuestionnaireResponse>("GET", `QuestionnaireResponse/${id}`);

/** Someone's unfinished response to this exact form version, if any. */
export async function findDraft(q: Questionnaire, author: string): Promise<QuestionnaireResponse | undefined> {
  return (await listResponses(canonicalOf(q), { status: ["in-progress"], author }))[0];
}

/**
 * Create or update a response. `authored` is set to now; the proxy stamps `author` with the
 * signed-in user (and records anonymous submissions to public forms), so `author` here is only
 * honoured when talking to a FHIR server directly.
 */
export async function saveResponse(qr: QuestionnaireResponse): Promise<QuestionnaireResponse> {
  const body = clean({ ...qr, authored: new Date().toISOString() });
  return qr.id ? req("PUT", `QuestionnaireResponse/${qr.id}`, body, ifMatch(qr)) : req("POST", "QuestionnaireResponse", body);
}

export async function deleteResponse(qr: QuestionnaireResponse) { await req("DELETE", `QuestionnaireResponse/${qr.id}`); }

export interface ValidationIssue { severity: "fatal" | "error" | "warning" | "information"; message: string; where?: string }
/**
 * Check a response against its form with HAPI's validator (QuestionnaireResponse/$validate).
 * The "should have narrative" best-practice warning (dom-6) is dropped: responses never carry one.
 */
export async function validateResponse(qr: QuestionnaireResponse): Promise<ValidationIssue[]> {
  const { meta: _m, ...body } = qr;
  let oo: any;
  try { oo = await req("POST", "QuestionnaireResponse/$validate", body); } catch (e) {
    if (e instanceof FhirError && e.outcome?.resourceType === "OperationOutcome") oo = e.outcome; else throw e;
  }
  return (oo.issue || [])
    .filter((i: any) => !/dom-6/.test(i.diagnostics ?? "") && !/^All OK$/i.test(i.diagnostics ?? ""))
    .map((i: any) => ({ severity: i.severity, message: i.diagnostics ?? i.details?.text ?? i.code, where: (i.expression ?? i.location ?? [])[0] }));
}
