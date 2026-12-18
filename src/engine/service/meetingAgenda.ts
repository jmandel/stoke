// PUT List/my-agenda-<24 hex>: a person's planned sessions for one meeting, kept in
// their private "user:<id>" scope. Row-level security does the hiding: only the
// person's own undelegated session holds that scope, so no one else (other users,
// anonymous readers, workspace admins, agent tokens) can read or write the List.
//
// Requires If-None-Match: * (create) or If-Match: W/"<version>" (update). The body
// is validated and stored in canonical form; references to the meeting and to
// every Appointment must resolve in public scope (checkReferences).

import type { SQL } from "bun";
import { executeCommand } from "../commit";
import { bindEvidence } from "../publication";
import { SearchError } from "../query";
import { parseResource, validateResource, isSubsetted } from "../wire";
import { userScope } from "../access";
import { evidenceFor, written } from "./collections";
import type { IssueWriter } from "./issueWriter";
import {
  MAX_AGENDA_ENTRIES,
  fromMyAgendaList,
  isMyAgendaList,
  myAgendaListId,
  toMyAgendaList,
} from "../../meetings/agendaList";

export const myAgendaPath = /^List\/my-agenda-[a-f0-9]{24}$/;
const ALLOWED = new Set(["resourceType", "id", "meta", "status", "mode", "code", "subject", "extension", "entry"]);
const invalid = (m: string) => new SearchError(m, 422);

/** Validate a submitted My agenda List and return its canonical form. */
export function checkMyAgendaList(raw: string, path: string, actor: string) {
  let r: any;
  try {
    r = parseResource(raw);
    validateResource(r);
  } catch {
    throw invalid("Invalid List");
  }
  if (!isMyAgendaList(r) || r.modifierExtension || r.implicitRules || isSubsetted(r) || Object.keys(r).some((k) => !ALLOWED.has(k)))
    throw invalid("Expected a My agenda List");
  if (r.status !== "current" || r.mode !== "working") throw invalid("A My agenda List is current and working");
  const parsed = fromMyAgendaList(r);
  if (!parsed) throw invalid("Check the meeting reference and Appointment entries");
  if ((r.entry?.length ?? 0) !== parsed.sessionIds.length) throw invalid("List each session once");
  if (parsed.sessionIds.length > MAX_AGENDA_ENTRIES) throw invalid(`Plan up to ${MAX_AGENDA_ENTRIES} sessions per meeting`);
  if (r.subject?.reference !== actor) throw new SearchError("You can only save your own agenda", 403);
  const id = myAgendaListId(actor, parsed.meetingId);
  if (path !== "List/" + id || r.id !== id) throw new SearchError("You can only save your own agenda", 403);
  return { id, meetingId: parsed.meetingId, list: toMyAgendaList({ who: actor, meetingId: parsed.meetingId, sessionIds: parsed.sessionIds }) };
}

export async function putMyAgenda(db: SQL, ctx: IssueWriter, req: Request, path: string) {
  if (ctx.method === "token") throw new SearchError("Agent tokens cannot change a personal agenda", 403);
  const match = req.headers.get("if-match"),
    create = req.headers.get("if-none-match") === "*";
  if (
    new URL(req.url).search ||
    req.headers.has("if-none-exist") ||
    (create ? match !== null : req.headers.has("if-none-match") || !/^W\/"[1-9]\d*"$/.test(match ?? ""))
  )
    throw new SearchError("Use If-None-Match: * or the current List ETag", 428);
  const raw = await req.text();
  const { list, meetingId } = checkMyAgendaList(raw, path, ctx.actor);
  const scope = userScope(ctx.actor);
  const result = await executeCommand(
    db,
    { scope, actor: ctx.actor, base: ctx.base, requiredCheck: ctx.requiredCheck, bindEvidence },
    "meeting-my-agenda",
    raw,
    async (tx) => {
      const access = await ctx.access(tx);
      if (access.only || access.ownerTask || access.issuesOnly || !access.scopes.includes(scope)) throw new SearchError("Choose an account first", 403);
      const [meeting] =
        await tx`select 1 from resource where key=${"Basic/" + meetingId} and kind='Basic' and scope='public' and not deleted for share`;
      if (!meeting) throw invalid("Unknown meeting");
      // Lock the head; a List in any other scope is not this person's to replace.
      const [head] = await tx`select scope from resource where key=${path} for update`;
      if (head && head.scope !== scope) throw new SearchError("Resource unavailable", 404);
      return () => ({
        resourceType: "Bundle",
        type: "transaction",
        entry: [
          { resource: list, request: { method: "PUT", url: path, ...(match ? { ifMatch: match } : { ifNoneMatch: "*" }) } },
          evidenceFor(ctx, path, create),
        ],
      });
    },
  );
  return written(result, ctx, create);
}
