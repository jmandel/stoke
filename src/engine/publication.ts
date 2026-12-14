// Stoke adapter for the trusted proxy's public workspace. Keep the core
// transaction processor independent of wiki markup and attendance policy.
import type { SQL } from "bun";
import { executeCommand, transaction } from "./commit";
import type { Writer } from "./commit";
import { SearchError } from "./query";
import { parseResource, serializeResource } from "./wire";
import { EXT_PAGE, draftIdOf } from "../wiki/model";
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
export async function workspaceTransaction(db: SQL, writer: Writer, bundle: any) {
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
        (e: any) => !["Composition", "Provenance", "QuestionnaireResponse"].includes(e.resource?.resourceType)
      )
    )
      throw new SearchError("Unexpected publication graph", 422);
    const draft = "Composition/" + draftIdOf(page.id);
    const [head] =
      await tx`select current_version from resource where key=${draft} and scope='public' and not deleted for share`;
    if (!head || proof.entity[0].what.reference !== draft + "/_history/" + head.current_version)
      throw new SearchError("The shared draft changed. Review it before publishing.", 412);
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
