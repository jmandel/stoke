import type { SQL, TransactionSQL } from "bun";
import { taskTrackerId } from "../../model";
import { editIssue, populateEdit } from "../../community/issueEdit";
import { reassign, populateReassignment } from "../../community/reassignment";
import { authorizeDecision } from "../../community/authority";
import { arg, workflowServer } from "../../workflow/server";
import { requireGeneration } from "../generations";
import { plan, SearchError } from "../query";
import type { Access } from "../store";
import { parseResource } from "../wire";

// Resolve issue, launch context, form and prior answers in one read snapshot.
// The caller controls the transition code, never the lookup paths.
export function prepareForm(
  db: SQL,
  task: string,
  input: any,
  identify: (tx: TransactionSQL) => Promise<{ access: Access; person?: string; delegated?: boolean }>
) {
  return db.begin(async (tx) => {
    await tx`set transaction isolation level repeatable read read only`;
    await requireGeneration(tx);
    const { access, person, delegated = false } = await identify(tx);
    await tx`set local role engine_reader`;
    await tx`set local time zone 'UTC'`;
    const bind = (value: Access) =>
      tx`select set_config('engine.access',${JSON.stringify(value)},true)`;
    await bind(access);
    const [issue] =
      await tx`select r.scope,v.body from resource r join revision v on r.key=v.key and r.current_version=v.version
     where r.key=${task} and r.kind='Task' and not r.deleted`;
    if (!issue) throw new SearchError("Unavailable", 404);
    const current = parseResource(issue.body);
    const code = arg(input, "transition");
    if (code === reassign || code === editIssue) {
      // The reader policy has admitted this specific Task. Resolve protected
      // appointments as the host, returning only allowed public destinations.
      await tx`set local role none`;
      return (code === editIssue ? populateEdit : populateReassignment)(tx, current, issue.scope, person, delegated);
    }
    // A delegated reader may use this issue's tracker to select a form.
    // Never expose the tracker resource or authorize a second issue.
    if (access.only) {
      const tracker = "Basic/" + taskTrackerId(current);
      await bind({
        ...access,
        scopes: [...new Set(["public", issue.scope])],
        only: [...access.only, tracker],
      });
    }
    const read = async (path: string) => {
      if (path === task) return current;
      const [kind, raw] = path.split("?");
      if (
        raw &&
        (kind === "Questionnaire" || kind === "QuestionnaireResponse")
      ) {
        const params = new URLSearchParams(raw);
        if (kind === "QuestionnaireResponse" && params.get("subject") !== task)
          throw new SearchError("Unexpected form context");
        const q = plan(kind, params);
        const hits = await tx.unsafe(q.sql + " limit " + q.count, q.values);
        if (!hits.length) return { entry: [] };
        const rows =
          await tx`select body from jsonb_to_recordset(${JSON.stringify(
            hits.map((h: any, i: number) => ({ ...h, i }))
          )}::text::jsonb) as p(key text,version integer, i bigint)
         join revision using(key,version) order by p.i`;
        return {
          entry: rows.map((r: any) => ({ resource: parseResource(r.body) })),
        };
      }
      if (!/^(Basic|Group|Practitioner)\/[A-Za-z0-9.-]{1,64}$/.test(path))
        throw new SearchError("Unsupported workflow dependency", 422);
      const [row] =
        await tx`select v.body from resource r join revision v on r.key=v.key and r.current_version=v.version where r.key=${path} and not r.deleted`;
      return row && parseResource(row.body);
    };
    const wf = workflowServer({
      authorizeCommunityDecision: async (stored, code) => {
        if (!person || stored !== current) throw new SearchError("Decision unavailable", 403);
        // The issue was read with the caller's grant. Elevate only for the
        // authority predicate, never for form or previous answer retrieval.
        await tx`set local role none`;
        const [{ now }] = await tx`select clock_timestamp() as now`;
        const choices = await authorizeDecision(tx, person, stored, code, now, false, delegated);
        await tx`set local role engine_reader`;
        return choices;
      },
      read,
      readCached: read,
      practitionerName: async (id) =>
        (await read("Practitioner/" + id))?.name?.[0]?.text ?? id,
      deny: (status, msg) => new SearchError(msg, status),
      send: async () => {
        throw Error("Unexpected write during population");
      },
    });
    const response = await wf.populate(task.slice("Task/".length), input, {
      practitioner: person?.slice("Practitioner/".length),
    });
    response.headers.set("cache-control", "private, no-store");
    return response;
  });
}
