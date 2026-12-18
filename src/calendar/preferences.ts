import { createHash, randomBytes, randomUUID } from "node:crypto";
import { CS_KIND, NS } from "../model";
import type { Actor, Call, Owner, Personal, Preference, Filter, Saved } from "./types";

export const failure = (status: number, message: string) =>
  Object.assign(new Error(message), { status });
const digest = (s: string) => createHash("sha256").update(s).digest("hex");

export function accountPreferences(actor: Actor) {
  return !!actor.practitioner && !actor.agent;
}
export const preferenceId = (who: string) =>
  "cal-p-" + digest(who).slice(0, 48);
/** Native PG RLS scope for a user's calendar preferences (matches userScope in engine/access). */
export const preferenceScope = (who: string) =>
  "user:" + who.replace(/^Practitioner\//, "");
export const preferenceUrl = NS + "/StructureDefinition/calendar-selections";

type RecordState = Personal & { tokens: Record<string, string> };

/**
 * Decode plain JSON calendar preferences stored in the user's native PG RLS scope (`user:<id>`).
 * No application-layer encryption or SESSION_SECRET is needed.
 */
export function decodePreferences(
  who: string,
  resource: any,
  _secret?: string
): RecordState {
  if (!resource)
    return {
      version: "",
      dates: [],
      series: [],
      owners: [],
      views: [],
      tokens: {},
    };
  const id = preferenceId(who);
  if (
    resource.id !== id ||
    resource.subject?.reference !== "Practitioner/" + who
  )
    throw failure(409, "Calendar ownership mismatch");
  const data = resource.extension?.find(
    (e: any) => e.url === preferenceUrl
  )?.valueString;
  let obj: any;
  try {
    obj = typeof data === "string" ? JSON.parse(data) : null;
  } catch {
    throw failure(409, "Calendar preferences are malformed");
  }
  if (!obj || typeof obj !== "object" || !Array.isArray(obj.series) || !Array.isArray(obj.views))
    throw failure(409, "Calendar preferences are malformed");
  // Earlier imports used the first dated call as their series identifier.
  const templateId = (sid: string) =>
    sid.replace(/^hl7-call-(\d+)$/, "hl7-series-$1");
  obj.series = obj.series.map(templateId);
  for (const view of obj.views)
    if (view.filter?.series)
      view.filter.series = view.filter.series.map(templateId);
  return {
    dates: Array.isArray(obj.dates) ? obj.dates : [],
    series: obj.series,
    owners: Array.isArray(obj.owners) ? obj.owners : [],
    views: obj.views,
    tokens: obj.tokens && typeof obj.tokens === "object" ? obj.tokens : {},
    version: resource.meta?.versionId ?? "",
  };
}

/**
 * Encode calendar preferences as a plain FHIR Basic resource for native PG RLS (`user:<id>`).
 */
export function encodePreferences(
  who: string,
  state: RecordState,
  _secret?: string
) {
  const id = preferenceId(who);
  const { version, ...body } = state;
  return {
    resourceType: "Basic",
    id,
    code: { coding: [{ system: CS_KIND, code: "calendar-preferences" }] },
    subject: { reference: "Practitioner/" + who },
    extension: [{ url: preferenceUrl, valueString: JSON.stringify(body) }],
  };
}

export function personal(state: RecordState): Personal {
  const { tokens, ...visible } = state;
  return visible;
}

function criteria(value: any): Filter {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw failure(400, "Invalid filter");
  const result: Filter = {};
  for (const [key, val] of Object.entries(value)) {
    if (key === "owners" || key === "series" || key === "ids") {
      if (
        !Array.isArray(val) ||
        val.length > 100 ||
        val.some((x) => typeof x !== "string" || !/^[\w.-]{1,80}$/.test(x))
      )
        throw failure(400, "Invalid filter choices");
      result[key] = [...new Set(val)];
    } else if (key === "mine" || key === "hideCancelled") {
      if (typeof val !== "boolean") throw failure(400, "Invalid filter option");
      result[key] = val;
    } else if (key === "q" && typeof val === "string" && val.length <= 200 && !/[\x00-\x1f\x7f]/.test(val))
      result.q = val.trim();
    else throw failure(400, "Unsupported calendar filter");
  }
  return result;
}

export function updatePreferences(
  who: string,
  state: RecordState,
  op: Preference,
  calls: Call[],
  owners: Owner[]
): string | undefined {
  if (!op || op.version !== state.version)
    throw failure(409, "Calendar changed. Refresh before trying again.");
  let token: string | undefined;
  if (op.action === "add" || op.action === "remove") {
    if (op.kind === "space") {
      if (typeof op.id !== "string" || !op.id)
        throw failure(400, "Choose a space");
      const ids = owners.filter((o) => o.space === op.id).map((o) => o.id);
      if (!ids.length) throw failure(404, "Space unavailable");
      state.owners =
        op.action === "add"
          ? [...new Set([...state.owners, ...ids])]
          : state.owners.filter((id) => !ids.includes(id));
      return;
    }
    const selection =
      op.kind === "date"
        ? state.dates
        : op.kind === "owner"
        ? state.owners
        : op.kind === "series"
        ? state.series
        : null;
    if (!selection || typeof op.id !== "string")
      throw failure(400, "Invalid calendar selection");
    const i = selection.indexOf(op.id);
    if (op.action === "add" && i < 0) {
      if (selection.length >= 2000) throw failure(400, "Too many selections");
      if (
        !(op.kind === "owner"
          ? owners.some((o) => o.id === op.id)
          : calls.some(
              (c) =>
                !c.isTemplate &&
                (op.kind === "series" ? c.series : c.id) === op.id
            ))
      )
        throw failure(404, "Calendar item unavailable");
      selection.push(op.id);
    } else if (op.action === "remove" && i >= 0) selection.splice(i, 1);
  } else if (op.action === "save") {
    if (
      typeof op.name !== "string" ||
      !op.name.trim() ||
      op.name.length > 80 ||
      /[\x00-\x1f\x7f]/.test(op.name) ||
      state.views.length >= 100
    )
      throw failure(
        400,
        "Use a name of up to 80 characters and at most 100 views"
      );
    const id = randomUUID();
    state.views.push({
      id,
      name: op.name.trim(),
      filter: criteria(op.filter),
      feed: false,
    });
    if (op.issue === true)
      return updatePreferences(
        who,
        state,
        { version: op.version, action: "issue", id },
        calls,
        owners
      );
  } else if (
    op.action === "delete" ||
    op.action === "issue" ||
    op.action === "revoke"
  ) {
    const view = state.views.find((v) => v.id === op.id);
    if (!view) throw failure(404, "Saved view unavailable");
    delete state.tokens[view.id];
    view.feed = op.action === "issue";
    if (op.action === "issue") {
      token = randomBytes(32).toString("base64url");
      state.tokens[view.id] = digest(token);
    } else if (op.action === "delete")
      state.views = state.views.filter((v) => v !== view);
  } else throw failure(400, "Unknown preference operation");
  return token;
}

export function resolveToken(
  state: RecordState,
  token: string
): Saved | undefined {
  const hash = digest(token);
  return state.views.find((v) => v.feed && state.tokens[v.id] === hash);
}
