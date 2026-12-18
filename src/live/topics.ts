// Subscription topics (docs/realtime-design.md, "2. Subscriptions"): what each topic means, which
// filters it accepts, and the pure matching the proxy runs for every event. Shared by the proxy
// (src/live/server/*), scripts/conformance.ts (which publishes each topic as an R4 Basic, see
// topicBasic below) and the browser client (src/live/client.ts).
//
// R4 has no SubscriptionTopic resource. The Subscriptions R4 Backport IG 1.1.0 left topic
// definitions out of scope for R4; its 1.2.0-ballot build adds an optional representation: a
// Basic with code http://hl7.org/fhir/fhir-types|SubscriptionTopic and the R5 elements as
// cross-version extensions (Basic/r4-encounter-complete). topicBasic follows that example exactly,
// including its mix of 5.0 (url, version, name, title, date, description, status) and 4.3
// (resourceTrigger, canFilterBy, notificationShape) extension URLs.
//
// A Subscription names a topic by canonical (Subscription.criteria = ${TOPIC_BASE}/<code>) and
// narrows it with backport-filter-criteria strings: "space=SIA", "Task?space=SIA,PCT" or
// "Task.status=done"; values separated by commas are alternatives, separate filters all apply.
import { NS } from "../model";

/** Browser clients opt into idle cleanup. Explicit SSE consumers retain their requested lifetime. */
export const BROWSER_TAB_TAG = { system: `${NS}/CodeSystem/subscription-lifecycle`, code: "browser-tab" };

export const TOPIC_BASE = `${NS}/SubscriptionTopic`;
export const topicUrl = (code: string) => `${TOPIC_BASE}/${code}`;
export const topicCode = (url: string | undefined): string | undefined => {
  if (!url) return;
  const code = url.startsWith(`${TOPIC_BASE}/`) ? url.slice(TOPIC_BASE.length + 1) : undefined;
  return code && TOPICS.some((t) => t.code === code) ? code : undefined;
};

/** Backport IG URLs (R4 Subscription profile, notifications, operations). */
export const BACKPORT = "http://hl7.org/fhir/uv/subscriptions-backport";
export const BP = {
  subscriptionProfile: `${BACKPORT}/StructureDefinition/backport-subscription`,
  filterCriteria: `${BACKPORT}/StructureDefinition/backport-filter-criteria`,
  channelType: `${BACKPORT}/StructureDefinition/backport-channel-type`,
  heartbeatPeriod: `${BACKPORT}/StructureDefinition/backport-heartbeat-period`,
  timeout: `${BACKPORT}/StructureDefinition/backport-timeout`,
  maxCount: `${BACKPORT}/StructureDefinition/backport-max-count`,
  payloadContent: `${BACKPORT}/StructureDefinition/backport-payload-content`,
  notificationProfile: `${BACKPORT}/StructureDefinition/backport-subscription-notification-r4`,
  statusProfile: `${BACKPORT}/StructureDefinition/backport-subscription-status-r4`,
};
/** Our custom channel type (Subscription.channel._type backport-channel-type). */
export const CS_CHANNEL_TYPE = `${NS}/CodeSystem/subscription-channel-type`;
/** On a Subscription: who owns it (Practitioner, or display "Anonymous"). Stamped by the proxy. */
export const EXT_SUB = {
  owner: `${NS}/StructureDefinition/subscription-owner`,
  /** The agent token (Basic/<id>) a Subscription was made with; it stops when the token does. */
  token: `${NS}/StructureDefinition/subscription-token`,
  /** Anonymous Subscriptions: a keyed hash of the client address (caps, and who may stream or delete it). */
  client: `${NS}/StructureDefinition/subscription-client`,
};

export type Kind = "attachment" | "issue" | "comment" | "sprint" | "filter" | "space" | "form" | "response" | "page" | "account" | "other";
export type TopicSource = "write" | "computed" | "message";
export interface TopicFilter { name: string; description: string; resource?: string }
export interface TopicDef {
  code: string; title: string; description: string; source: TopicSource;
  /** R5 resourceTrigger equivalents (for the published Basic). */
  triggers: { resource: string; interactions: ("create" | "update" | "delete")[]; description: string; fhirPath?: string }[];
  filters: TopicFilter[];
  /** Topics only principals who may write the subject can use (doc-update). */
  writeOnly?: boolean;
}

const f = (name: string, description: string, resource?: string): TopicFilter => ({ name, description, ...(resource ? { resource } : {}) });
const ANY = ["create", "update", "delete"] as ("create" | "update" | "delete")[];
const WRITABLE = ["Task", "Communication", "DocumentReference", "Basic", "Group", "Questionnaire", "QuestionnaireResponse", "Composition", "Practitioner"];

export const TOPICS: TopicDef[] = [
  {
    code: "site-activity", title: "Site activity", source: "write",
    description: "Any committed write anywhere in the workspace.",
    triggers: WRITABLE.map((resource) => ({ resource, interactions: ANY, description: `Any change to a ${resource}` })),
    filters: [f("kind", "What changed: issue, comment, attachment, sprint, filter, space, form, response, page, account")],
  },
  {
    code: "space-activity", title: "Space activity", source: "write",
    description: "Writes in one space: its issues, comments on them, sprints, the space itself, its forms and their responses, its pages, drafts and attachments.",
    triggers: ["Task", "Communication", "DocumentReference", "Basic", "Group", "Questionnaire", "QuestionnaireResponse", "Composition"].map((resource) => ({ resource, interactions: ANY, description: `A ${resource} in the space changed` })),
    filters: [f("space", "Space key, e.g. SIA"), f("kind", "issue, comment, attachment, sprint, space, form, response, page")],
  },
  {
    code: "object-activity", title: "Object activity", source: "write",
    description: "Writes to one resource, and to the attachments, comments and responses about it (DocumentReference.context.related, Communication.partOf, QuestionnaireResponse.subject, responses to a form, a page's draft).",
    triggers: ["Task", "Communication", "DocumentReference", "Group", "Questionnaire", "QuestionnaireResponse", "Basic", "Composition"].map((resource) => ({ resource, interactions: ANY, description: `The resource, or a ${resource} about it, changed` })),
    filters: [f("focus", "The resource, e.g. Task/abc (required)")],
  },
  {
    code: "issue-changed", title: "Issue changed", source: "write",
    description: "An issue (Task) was created, updated or deleted.",
    triggers: [{ resource: "Task", interactions: ANY, description: "Any Task change" }],
    filters: [f("space", "Space key", "Task"), f("type", "Issue type code (bug, story, decision, fill-form, …)", "Task"), f("assignee", "Practitioner id of the assignee (Task.owner)", "Task"), f("status", "Board column: backlog, todo, inprogress, review, done", "Task")],
  },
  {
    code: "comment-posted", title: "Comment posted", source: "write",
    description: "A new comment (Communication) was posted.",
    triggers: [{ resource: "Communication", interactions: ["create"], description: "A Communication was created" }],
    filters: [f("focus", "What the comment is on (partOf), e.g. Task/abc", "Communication"), f("space", "Space key", "Communication"), f("mentioned", "Practitioner id @-mentioned (Communication.recipient)", "Communication")],
  },
  {
    code: "form-response-submitted", title: "Form response submitted", source: "write",
    description: "A form response became completed (submitted) or amended.",
    triggers: [{ resource: "QuestionnaireResponse", interactions: ["create", "update"], description: "status is completed or amended in the new version", fhirPath: "%current.status = 'completed' or %current.status = 'amended'" }],
    filters: [f("form", "The form's canonical url (any version), or url|version", "QuestionnaireResponse"), f("space", "Space key of the form", "QuestionnaireResponse")],
  },
  {
    code: "form-request-completed", title: "Form request completed", source: "write",
    description: "A form request (Task with code fill-form) moved to Done.",
    triggers: [{ resource: "Task", interactions: ["update"], description: "a fill-form Task entered the Done column", fhirPath: "%previous.businessStatus.coding.code != 'done' and %current.businessStatus.coding.code = 'done'" }],
    filters: [f("owner", "Practitioner id of the person asked (Task.owner)", "Task"), f("space", "Space key", "Task")],
  },
  {
    code: "decision-decided", title: "Decision decided", source: "write",
    description: "A decision issue (Task with code decision) moved to Done.",
    triggers: [{ resource: "Task", interactions: ["update"], description: "a decision Task entered the Done column" }],
    filters: [f("space", "Space key", "Task")],
  },
  {
    code: "presence", title: "Presence", source: "message",
    description: "Who is viewing or editing what (client messages through $process-message; never stored).",
    triggers: [],
    filters: [f("subject", "What is being viewed, e.g. Task/abc"), f("space", "Space key")],
  },
  {
    code: "doc-update", title: "Co-editing update", source: "message", writeOnly: true,
    description: "Co-editing updates for one doc (one long-text field of one resource), as messages; never stored.",
    triggers: [],
    filters: [f("doc", "Doc id: resource reference + path, e.g. Task/abc#description")],
  },
];
export const topicDef = (code: string) => TOPICS.find((t) => t.code === code);

/** What the proxy knows about one committed change, as the topics and filters see it. */
export interface Facts {
  type: string; id: string; version?: string;
  action: "create" | "update" | "delete";
  kind: Kind;
  /** Space key the resource belongs to, when it belongs to one. */
  space?: string;
  /** An issue that moved: the space key it left (space filters match it too). */
  prevSpace?: string;
  /** References this change is "about" besides itself: partOf, subject, the form (Questionnaire/<id>). */
  about: string[];
  issueType?: string; assignee?: string; column?: string; prevColumn?: string; owner?: string;
  mentioned?: string[];
  /** A response's form: url and url|version. */
  form?: string; formVersion?: string; formRole?: string;
  qrStatus?: string; prevQrStatus?: string;
  /** Track and event Group ids (with keys) a response or Group belongs to. */
  track?: string; trackKey?: string; event?: string; eventKey?: string;
  /** Top-level elements (and extension:<name>) that differ from the previous version, when known. */
  changed?: string[];
}

/** A Subscription's filters: name -> accepted values (alternatives); each name must match. */
export type Filters = Record<string, string[]>;

/** "Task?space=SIA,PCT", "space=SIA", "Task.status=done" -> [name, values]. */
export function parseFilter(s: string): { name: string; values: string[] } | undefined {
  const q = s.includes("?") ? s.slice(s.indexOf("?") + 1) : s;
  const out: { name: string; values: string[] }[] = [];
  for (const part of q.split("&")) {
    const m = /^(?:[A-Z][A-Za-z]+\.)?([a-z][a-z-]*)(?::[a-z-]+)?=(.+)$/.exec(part.trim());
    if (!m) return;
    let decoded: string;
    try { decoded = decodeURIComponent(m[2]); } catch { return; }
    out.push({ name: m[1], values: decoded.split(",").map((v) => v.trim()).filter(Boolean) });
  }
  return out.length === 1 ? out[0] : undefined;
}
/** Several "a=1&b=2" style filters in one string are allowed too. */
export function parseFilters(strings: string[]): Filters | string {
  const fs: Filters = {};
  for (const s of strings) {
    const q = s.includes("?") ? s.slice(s.indexOf("?") + 1) : s;
    for (const part of q.split("&")) {
      const p = parseFilter(part);
      if (!p || !p.values.length) return `Filter "${s}" is not name=value (e.g. space=SIA or Task?space=SIA)`;
      fs[p.name] = Object.hasOwn(fs, p.name) ? fs[p.name].filter((v) => p.values.includes(v)) : p.values;
    }
  }
  return fs;
}
export const formatFilters = (fs: Filters) => Object.entries(fs).map(([k, v]) => `${k}=${v.join(",")}`);

/** Does this change trigger the topic (before filters)? Message and computed topics never match a change. */
export function triggers(topic: string, x: Facts): boolean {
  switch (topic) {
    case "site-activity": return true;
    case "space-activity": return Boolean(x.space);
    case "object-activity": return true; // the focus filter decides
    case "issue-changed": return x.type === "Task";
    case "comment-posted": return x.type === "Communication" && x.action === "create";
    case "form-response-submitted": return x.type === "QuestionnaireResponse" && x.action !== "delete" && (x.qrStatus === "completed" || x.qrStatus === "amended") && x.prevQrStatus !== x.qrStatus;
    case "form-request-completed": return x.type === "Task" && x.issueType === "fill-form" && x.column === "done" && x.prevColumn !== "done" && x.action !== "delete";
    case "decision-decided": return x.type === "Task" && x.issueType === "decision" && x.column === "done" && x.prevColumn !== "done" && x.action !== "delete";
    default: return false;
  }
}

const anyOf = (want: string[], have: (string | undefined)[]) => want.some((w) => have.some((h) => h != null && h === w));

/** Do the filters accept this change? Unknown filter names never match (they are refused on create). */
export function filtersAccept(fs: Filters, x: Facts): boolean {
  for (const [name, want] of Object.entries(fs)) {
    let ok: boolean;
    switch (name) {
      case "kind": ok = want.includes(x.kind); break;
      case "space": ok = anyOf(want, [x.space, x.prevSpace]); break;
      case "focus": ok = anyOf(want, [`${x.type}/${x.id}`, ...x.about]); break;
      case "type": ok = anyOf(want, [x.issueType]); break;
      case "assignee": ok = anyOf(want.map(bare), [x.assignee]); break;
      case "owner": ok = anyOf(want.map(bare), [x.owner]); break;
      case "status": ok = anyOf(want, [x.column]); break;
      case "mentioned": ok = want.map(bare).some((w) => (x.mentioned || []).includes(w)); break;
      case "form": ok = anyOf(want, [x.form, x.formVersion]); break;
      case "track": ok = anyOf(want.map(bareGroup), [x.track, x.trackKey]); break;
      case "event": ok = anyOf(want.map(bareGroup), [x.event, x.eventKey]); break;
      default: ok = false;
    }
    if (!ok) return false;
  }
  return true;
}
const bare = (v: string) => v.replace(/^Practitioner\//, "");
const bareGroup = (v: string) => v.replace(/^Group\//, "");

/** Filters for a non-FHIR event (presence, doc-update, computed events): matched against its attributes. */
export function attrsAccept(fs: Filters, attrs: Record<string, string | string[] | undefined>): boolean {
  for (const [name, want] of Object.entries(fs)) {
    const have = [attrs[name]].flat().filter(Boolean) as string[];
    const norm = (v: string) => bareGroup(v);
    if (!want.some((w) => have.some((h) => h === w || norm(h) === norm(w)))) return false;
  }
  return true;
}

/** The topic as an R4 Basic, following the backport IG 1.2.0-ballot example Basic/r4-encounter-complete. */
export function topicBasic(t: TopicDef, opts: { version: string; date: string }): any {
  const X5 = "http://hl7.org/fhir/5.0/StructureDefinition/extension-SubscriptionTopic";
  const X43 = "http://hl7.org/fhir/4.3/StructureDefinition/extension-SubscriptionTopic";
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return {
    resourceType: "Basic", id: `topic-${t.code}`,
    text: { status: "generated", div: `<div xmlns="http://www.w3.org/1999/xhtml"><p><b>Subscription topic: ${esc(t.title)}</b> (${esc(topicUrl(t.code))})</p><p>${esc(t.description)}</p>${t.filters.length ? `<p>Filters: ${t.filters.map((x) => `<code>${x.name}</code> (${esc(x.description)})`).join("; ")}</p>` : ""}</div>` },
    extension: [
      { url: `${X5}.url`, valueUri: topicUrl(t.code) },
      { url: `${X5}.version`, valueString: opts.version },
      { url: `${X5}.name`, valueString: t.code.replace(/(^|-)(\w)/g, (_, __, c) => c.toUpperCase()) },
      { url: `${X5}.title`, valueString: t.title },
      { url: `${X5}.date`, valueDateTime: opts.date },
      { url: `${X5}.description`, valueMarkdown: `${t.description}${t.source === "computed" ? " Computed by the Stoke proxy." : t.source === "message" ? " Carried by client messages, not resource writes; delivered on the SSE channel as its own event type." : ""}` },
      ...t.triggers.map((tr) => ({
        url: `${X43}.resourceTrigger`,
        extension: [
          { url: "description", valueMarkdown: tr.description },
          { url: "resource", valueUri: `http://hl7.org/fhir/StructureDefinition/${tr.resource}` },
          ...tr.interactions.map((i) => ({ url: "supportedInteraction", valueCode: i })),
          ...(tr.fhirPath ? [{ url: "fhirPathCriteria", valueString: tr.fhirPath }] : []),
        ],
      })),
      ...t.filters.map((x) => ({
        url: `${X43}.canFilterBy`,
        extension: [
          { url: "description", valueMarkdown: x.description },
          ...(x.resource ? [{ url: "resource", valueUri: x.resource }] : []),
          { url: "filterParameter", valueString: x.name },
        ],
      })),
      ...[...new Set(t.triggers.map((tr) => tr.resource))].map((resource) => ({ url: `${X43}.notificationShape`, extension: [{ url: "resource", valueUri: resource }] })),
    ],
    modifierExtension: [{ url: `${X5}.status`, valueCode: "active" }],
    code: { coding: [{ system: "http://hl7.org/fhir/fhir-types", code: "SubscriptionTopic" }] },
  };
}
