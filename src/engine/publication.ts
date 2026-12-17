// Stoke adapter for the trusted proxy's public workspace. Keep the core
// transaction processor independent of wiki markup and attendance policy.
import type { SQL, TransactionSQL } from "bun";
import { executeCommand, transaction } from "./commit";
import type { Writer } from "./commit";
import { operationSystem, operationCoding, autoVersion, participantSystem } from "../provenance";
import { SearchError } from "./query";
import { guardBallotCommit } from "./writeAdmission";
import { parseResource, parseRevision, serializeResource } from "./wire";
import { isDeepStrictEqual } from "node:util";
import { eventPageOf } from "../connectathon/model";
import { participationFromPage } from "../connectathon/pages";
import { compositionToPage, EXT_PAGE, draftIdOf } from "../wiki/model";
import { fencedBlocks } from "../wiki/fences";
import { parseQuarterBlock, sessionsOf } from "../wiki/quarters";
import { canonicalOf } from "../forms/model";

function schedules(sections: any[], ids = new Map<string, Set<string>>()) {
  for (const section of sections) {
    const text = section.extension?.find((e: any) => e.url === EXT_PAGE.markdown)?.valueMarkdown ?? "";
    for (const {
      value: { form, session },
    } of fencedBlocks(text, "quarters", parseQuarterBlock)) {
      if (!ids.has(form)) ids.set(form, new Set());
      if (session) ids.get(form)!.add(session);
    }
    schedules(section.section ?? [], ids);
  }
  return ids;
}

function published(entries: any[]) {
  return entries.find(
    (e) =>
      e.resource?.resourceType === "Provenance" &&
      e.resource.entity?.some(
        (x: any) =>
          x.role === "source" &&
          x.what?.reference?.startsWith("Composition/") &&
          /-draft\/_history\/[1-9]\d*$/.test(x.what.reference)
      )
  );
}
// Only the trusted proxy prepares these automatic records. Leave separately
// imported history, workflow activities and versioned sources intact.
export const bindEvidence: NonNullable<Writer["bindEvidence"]> = (changes) => {
  const targets = new Map<string, (typeof changes)[number]>();
  for (const change of changes) {
    if (change.skip) throw new SearchError("Conditional create already matched", 409);
    targets.set(change.url, change);
    if (change.e.fullUrl) targets.set(change.e.fullUrl, change);
  }
  for (const { kind, e } of changes) {
    const proof = e.resource;
    if (kind !== "Provenance" || !proof?.meta?.extension?.some(
      (x: any) => x.url === autoVersion && x.valueString === "target"
    )) continue;
    const action = proof.activity?.coding?.find((c: any) =>
      c.system === operationSystem && ["CREATE","UPDATE","DELETE"].includes(c.code)
    );
    if (!action) continue;
    const ref = proof.target?.[0];
    const target = targets.get(ref?.reference);
    if (!target || (action.code === "DELETE") !== (target.method === "DELETE"))
      throw new SearchError("Attribution does not match the workspace change", 422);
    if (target.method === "DELETE") {
      // The new version is the tombstone. Pin the live revision it replaced.
      ref.reference = target.url + "/_history/" + (target.version - 1);
    } else {
      Object.assign(action, operationCoding(target.existing ? "UPDATE" : "CREATE"));
    }
  }
};

// Publication credit belongs to the reviewed revisions. A rename changes
// page.lastUpdated without consuming a draft, and a discard reuses the id.
async function creditDraft(tx: TransactionSQL, proof: any, page: string, draft: string, reviewed: number) {
  // Only accept a public proof committed with the revision it targets.
  // A DELETE also targets the last live revision, in a later transaction.
  const evidence = (key: string, after: number) => tx`
    select v.version, p.body
    from revision v
    join term t on t.code='target' and t.scope='public'
      and t.folded_digest=md5(lower(v.key||'/_history/'||v.version))::uuid
      and t.value=v.key||'/_history/'||v.version
    join resource r on r.key=t.key and r.kind='Provenance' and r.scope='public' and not r.deleted
    join revision p on p.key=r.key and p.version=r.current_version and p.written_by=v.written_by
    where v.key=${key} and v.scope='public' and v.body is not null and v.version>${after}
    order by v.version,t.key`;
  const [discard] = await tx`select version from revision
    where key=${draft} and scope='public' and body is null order by version desc limit 1`;
  let after = discard?.version ?? 0;
  const prefix = draft + "/_history/";
  for (const row of await evidence(page, 0)) {
    for (const entity of parseRevision(row.body).entity ?? []) {
      const ref = entity.what?.reference;
      if (entity.role !== "source" || !ref?.startsWith(prefix)) continue;
      const version = Number(ref.slice(prefix.length));
      if (Number.isInteger(version) && version <= reviewed) after = Math.max(after, version);
    }
  }
  const credited = new Set(proof.agent.map((a: any) => a.who?.reference));
  for (const row of await evidence(draft, after)) {
    if (row.version > reviewed) break;
    for (const agent of parseRevision(row.body).agent ?? []) {
      const reference = agent.who?.reference;
      if (!/^Practitioner\/[A-Za-z0-9.-]+$/.test(reference) || credited.has(reference) ||
          !agent.type?.coding?.some((c: any) => c.system === participantSystem && c.code === "author")) continue;
      credited.add(reference);
      proof.agent.push({
        type: { coding: [{ system: participantSystem, code: "author", display: "Author" }] },
        who: { reference },
      });
    }
  }
}

// The proxy publishes an event track and its generated sign-up form
// atomically. A change of roles or scenarios can refresh an existing form.
function generatedSignUp(e:any, page:any) {
  if (!page?.id || !eventPageOf(page) || e.request?.method!=="PUT") return false;
  const q=e.resource;
  const expected=participationFromPage(page.id,compositionToPage(page));
  return e.request.url==="Questionnaire/"+expected.id && q.id===expected.id &&
    q.url===expected.url && q.status===expected.status && q.title===expected.title &&
    q.useContext?.length===1 && q.useContext[0].valueReference?.reference===page.subject?.reference &&
    isDeepStrictEqual(q.item,expected.item);
}

export async function workspaceTransaction(
  db: SQL,
  principal: Writer,
  bundle: any,
  comment?: { key: string; digest: string; onReplay: () => void },
  ballotOwner?: string | null
) {
  const writer: Writer = { ...principal, bindEvidence };
  if (ballotOwner != null) {
    const raw = serializeResource(bundle);
    return executeCommand(db, writer, "ballot", raw, async tx => {
      await guardBallotCommit(tx, ballotOwner);
      return () => parseResource(raw);
    });
  }
  if (comment) {
    const raw = serializeResource(bundle);
    return executeCommand(db, { ...writer, key: comment.key }, "comment", comment.digest,
      async () => () => parseResource(raw), comment.onReplay);
  }
  if (!Array.isArray(bundle.entry) || !published(bundle.entry)) return transaction(db, writer, bundle);
  const raw = serializeResource(bundle);
  return executeCommand(db, writer, "publish", raw, async (tx) => async () => {
    const copy = parseResource(raw),
      entries = copy.entry;
    const proof = published(entries).resource;
    const page = entries.find(
      (e: any) =>
        e.request.url === proof.target[0].reference &&
        e.request.method === "PUT" &&
        e.resource?.resourceType === "Composition"
    )?.resource;
    if (
      writer.scope !== "public" ||
      !page?.id ||
      entries.some(
        (e: any) => e.resource?.resourceType === "Questionnaire"
          ? !generatedSignUp(e, page)
          : !["Composition", "Provenance", "QuestionnaireResponse"].includes(e.resource?.resourceType)
      )
    )
      throw new SearchError("Unexpected publication graph", 422);
    const draft = "Composition/" + draftIdOf(page.id);
    const [head] =
      await tx`select current_version from resource where key=${draft} and scope='public' and not deleted for share`;
    if (!head || proof.entity[0].what.reference !== draft + "/_history/" + head.current_version)
      throw new SearchError("The shared draft changed. Review it before publishing.", 412);
    await creditDraft(tx, proof, "Composition/" + page.id, draft, head.current_version);
    const cite = (key: string, version: number) =>
      proof.entity.push({ role: "source", what: { reference: key + "/_history/" + version } });
    for (const [id, focus] of schedules(page.section ?? [])) {
      const key = "Questionnaire/" + id;
      const [schedule] =
        await tx`select v.body,v.version from resource r join revision v on r.key=v.key and v.version=r.current_version where r.key=${key} and r.scope='public' and not r.deleted`;
      if (!schedule) throw new SearchError("Attendance schedule unavailable", 422);
      const q = parseResource(schedule.body);
      const sessions = new Set(sessionsOf(q).map((s) => s.id));
      if ([...focus].some((s) => !sessions.has(s))) throw new SearchError("Unknown attendance session", 422);
      cite(key, schedule.version);
      const canonical = canonicalOf(q);
      const visits = await tx`select distinct r.key,r.current_version from term t join resource r on r.key=t.key
        where t.code='questionnaire' and t.folded_digest=md5(lower(${canonical}))::uuid and t.value=${canonical}
        and r.kind='QuestionnaireResponse' and r.scope='public' and not r.deleted order by r.key`;
      for (const v of visits) cite(v.key, v.current_version);
    }
    return copy;
  });
}
