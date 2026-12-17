import { contentDecisions } from "../src/port/contentPolicy";
// Private, read-only source comparison. The output contains only aggregate
// counts. Run alongside the independent eligible issue coverage check.
// Usage: bun --no-env-file scripts/preview-source-evidence.ts STAGE STAGE_SHA RUN IDENTITY
// Exit 2 flags restricted, unreconciled or missing comments. An isolated
// aggregate report cannot authorize publication or establish file coverage.
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { archiveLines } from "../src/engine/archive/lines";
import { approvedJiraComment, jiraCommentPolicyVersion, jiraSelection } from "../src/port/jiraExport";
import { jiraAccountSystem } from "../src/port/jiraAccounts";
import { factsOf, isRestricted, taskIdOf } from "../src/workflow/replay";
import { digest } from "./community-resources";
import { CREDITED_AUTHOR, EXT } from "../src/model";

function check(ok: unknown): asserts ok {
  if (!ok) throw Error("Invalid source evidence");
}
function pinned(file: string, sha: string) {
  const bytes = readFileSync(file);
  check(createHash("sha256").update(bytes).digest("hex") === sha);
  return JSON.parse(bytes.toString());
}
const fingerprint = (value: any) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const commentKey = (created: string, body: string, name: string, display: string) =>
  fingerprint([created, body, name, display]);

export async function evidence(stage: string, pin: string, run: string, identity: string) {
  const receipt = pinned(join(stage, "preview.json"), pin);
  const dir = join(stage, "database");
  const manifest = pinned(join(dir, "manifest.json"), receipt.database);
  const build = pinned(join(run, "manifest.json"), receipt.pin);
  const policy = pinned(join(identity, "manifest.json"), receipt.policy);
  const bindings = new Map<string, string>();
  for (const binding of pinned(join(identity, "review/bindings.json"), policy.bindings)) {
    const [system, key] = JSON.parse(binding.key);
    if (system === jiraAccountSystem) bindings.set(key, "Practitioner/" + binding.target);
  }
  const targetCounts = new Map<string, number>();
  for (const target of bindings.values()) targetCounts.set(target, 1 + (targetCounts.get(target) ?? 0));
  const source = realpathSync(join(run, "../../inputs/community.db"));
  const sealed = () => check(!["-wal", "-shm", "-journal"].some(s => existsSync(source + s))
    && digest(source) === build.inputs["community.db"]);
  sealed();
  const counts: Record<string, number> = {
    binaryHeads: 0, wrongOwner: 0, wrongTime: 0, unexpectedComments: 0,
    creditedByline: 0, pageVersionsWithPractitioner: 0,
    jiraCommentPolicyVersion, approvedRoleComments: 0, restrictedComments: 0, publicRestrictedComments: 0, unverifiedComments: 0,
  };
  const add = (key: string, n = 1) => { counts[key] = (counts[key] ?? 0) + n; };
  const expected = new Map<string, { owner: string; sent: number; created: number; restricted: boolean; reviewed?: string }>();
  const files = new Set<string>();
  const db = new Database(source, { readonly: true });
  try {
    const rawComments = new Map<string, { key?: string; signature: string; restricted: boolean; approved: boolean }[]>();
    const selection = jiraSelection({
      observe(raw) {
        const comments = raw.fields.comment;
        if (comments?.total) {
          check(!rawComments.has(raw.key));
          if (comments.startAt === 0 && comments.total === comments.comments?.length) {
            rawComments.set(raw.key, comments.comments.map((c: any) => ({
              key: c.id && c.author?.key,
              restricted: !!c.visibility || isRestricted(c),
              approved: !!c.visibility && !isRestricted(c) && approvedJiraComment(raw.key, c),
              signature: commentKey(c.created, c.body, c.author?.name, c.author?.displayName),
            })));
          }
        }
        if (raw.fields.attachment?.length) {
          add("rawFiles", raw.fields.attachment.length);
          add("rawFileIssues");
        }
      },
    }, "placement");
    selection.include(db);
    // Only explicitly withheld issues may be absent from this public snapshot.
    const withheld = contentDecisions().withheldIssues;
    check([...selection.excluded].every(key => withheld.has(key)));
    for (const { key, data } of db.query<{key:string;data:string}, []>("select key,data from issues").iterate()) {
      if (withheld.has(key)) continue;
      check(selection.byKey.has(key));
      const doc = JSON.parse(data);
      const owner = "Task/" + taskIdOf(key);
      if (doc.attachments?.length) {
        files.add(owner);
        add("sourceFiles", doc.attachments.length);
        for (const file of doc.attachments) add("sourceFileBytes", file.size ?? 0);
      }
      if (!doc.comments?.length) continue;
      const comments = factsOf(doc, { id: () => undefined, handle: h => h, fallback: "" }, () => "").comments;
      const raw = rawComments.get(key);
      for (const [i, comment] of comments.entries()) {
        const c = doc.comments[i], r = raw?.[i];
        const same = r && raw?.length === comments.length &&
          r.signature === commentKey(c.created_at, c.body, c.author?.username, c.author?.name);
        if (same && r.restricted && r.approved) add("approvedRoleComments");
        const restricted = !!c.visibility || isRestricted(c) || !!(same && r.restricted && !r.approved);
        const witnessed = same && !restricted && r.key;
        const reviewed = witnessed ? bindings.get(witnessed) : undefined;
        if (!same || !r?.key) add("unverifiedComments");
        if (restricted) add("restrictedComments");
        add("sourceComments");
        if (witnessed) add("witnessedComments");
        if (reviewed) add("reviewedComments");
        check(!expected.has(comment.id));
        expected.set(comment.id, { owner, sent: Date.parse(comment.time), created: Date.parse(doc.created_at), restricted, reviewed });
      }
    }
    add("sourceFileIssues", files.size);
  } finally { db.close(); }
  sealed();
  async function* lines(table: string) {
    const hash = createHash("sha256");
    for await (const batch of archiveLines(join(dir, table + ".ndjson"), chunk => hash.update(chunk)))
      yield* batch;
    check(hash.digest("hex") === manifest.files[table].sha256);
  }
  const heads = new Map<string, number>();
  const people = new Set<string>();
  for await (const line of lines("resource")) {
    if (!/^\{"key":"(Communication|Composition|Practitioner|Task|Binary|DocumentReference)\//.test(line)) continue;
    const row = JSON.parse(line);
    if (row.deleted || row.scope !== "public") continue;
    if (row.kind === "Practitioner") people.add(row.key);
    if (row.kind === "Binary") add("binaryHeads");
    if (row.kind === "DocumentReference") add("documentHeads");
    if (["Communication", "Composition", "Task", "DocumentReference"].includes(row.kind)) heads.set(row.key, row.current_version);
  }
  check(heads.size > 0 && people.size > 0);
  const restrictedIds = new Set<string>();
  for (const [id, comment] of expected)
    if (comment.restricted) restrictedIds.add("Communication/" + id);
  const restrictedOwners = new Set<string>();
  const senders = new Map<string, string>();
  for await (const line of lines("revision")) {
    if (line.startsWith('{"key":"Provenance/')) {
      if (!line.includes("Communication/")) continue;
      const p = JSON.parse(JSON.parse(line).body);
      for (const t of p.target ?? []) {
        const key = t.reference?.split("/_history/")[0];
        if (restrictedIds.has(key)) add("restrictedProvenanceTargets");
        const sender = senders.get(key);
        if (!sender) continue;
        add("commentProvenance");
        if (p.agent?.some((a: any) => a.who?.reference === sender)) add("sameSenderProvenance");
      }
      continue;
    }
    if (!/^\{"key":"(Communication|Composition|Task|DocumentReference)\//.test(line)) continue;
    const { key, body, version } = JSON.parse(line);
    if (restrictedIds.has(key)) add("restrictedCommentRevisions");
    if (heads.get(key) !== version) continue;
    heads.delete(key);
    if (key.startsWith("Composition/")) {
      add("wikiHeads");
      if (body.includes("confluence.hl7.org/download/attachments/")) add("wikiHeadsWithExternalFileLink");
      if (body.includes("jira.hl7.org/secure/attachment/")) add("wikiHeadsWithJiraFileLink");
      continue;
    }
    if (key.startsWith("DocumentReference/")) {
      const r = JSON.parse(body);
      if (r.type?.coding?.some((coding: any) => coding.code === "confluence-version")) {
        add("pageVersions");
        if (r.author?.some((a: any) => a.display?.trim())) add("pageVersionsWithAuthor");
        if (r.author?.some((a: any) => a.reference?.startsWith("Practitioner/"))) add("pageVersionsWithPractitioner");
      }
      continue;
    }
    if (key.startsWith("Task/")) {
      if (body.includes("jira.hl7.org/secure/attachment/")) add("tasksWithFileUrl");
      if (body.includes(EXT.sourceAttachmentUnavailable) &&
          JSON.parse(body).extension.some((e: any) => e.url === EXT.sourceAttachmentUnavailable && e.valueBoolean))
        add(files.has(key) ? "fileIssuesWithNotice" : "otherNotices");
      continue;
    }
    const c = JSON.parse(body);
    const owner = c.partOf?.[0]?.reference;
    const sender = c.sender?.reference;
    const kind = owner?.startsWith("Task/") ? "jira" : owner?.startsWith("Composition/") ? "wiki" : "other";
    add(kind + "Comments");
    if (!sender) add(kind + "SenderAbsent");
    if (people.has(sender)) add(kind + "SenderPresent");
    if (sender === "Practitioner/jira-unknown") add("jiraUnknown");
    if (c.payload?.[0]?.contentString?.trim()) add(kind + "Nonempty");
    if (sender) senders.set(key, sender);
    if (kind !== "jira") continue;
    if (body.includes("jira.hl7.org/secure/attachment/")) add("jiraCommentsWithFileUrl");
    const comment = expected.get(c.id);
    if (!comment) { add("unexpectedComments"); continue; }
    if (comment.restricted) {
      add("publicRestrictedComments");
      restrictedOwners.add(comment.owner);
    }
    if (owner === comment.owner && Date.parse(c.sent) === comment.sent) add("ownerAndTimeMatch");
    if (owner !== comment.owner) add("wrongOwner");
    if (Date.parse(c.sent) !== comment.sent) {
      add("wrongTime");
      if (comment.sent < comment.created && Date.parse(c.sent) === comment.created)
        add("preCreationCommentClamped");
      add("timeDifferenceMilliseconds", Math.abs(Date.parse(c.sent) - comment.sent));
    }
    const credit = c.extension?.find((e:any) => e.url === CREDITED_AUTHOR)?.valueReference?.reference;
    if (credit) add("creditedByline");
    if (comment.reviewed && targetCounts.get(comment.reviewed)! > 1) {
      add("aliasComments");
      if (comment.reviewed !== sender) add("aliasMismatch");
    }
    if (comment.reviewed && sender !== comment.reviewed && credit === comment.reviewed)
      add("mismatchWithReviewedByline");
    if (comment.reviewed) add(comment.reviewed === sender ? "senderMatchesBinding" : "senderDiffersFromBinding");
    expected.delete(c.id);
  }
  check(heads.size === 0);
  let omitted = 0;
  for (const comment of expected.values()) if (comment.restricted) omitted++;
  add("omittedRestrictedComments", omitted);
  add("missingComments", expected.size - omitted);
  add("publicRestrictedOwners", restrictedOwners.size);
  return counts;
}

export function commentCoveragePasses(result: Record<string, number>) {
  return !(result.restrictedCommentRevisions || result.restrictedProvenanceTargets ||
    result.publicRestrictedComments || result.unverifiedComments || result.unexpectedComments ||
    result.missingComments || result.wrongOwner || result.wrongTime !== (result.preCreationCommentClamped ?? 0));
}

if (import.meta.main) {
  try {
    const [stage, pin, run, identity] = process.argv.slice(2);
    const result = await evidence(stage, pin, run, identity);
    console.log(JSON.stringify(result));
    if (!commentCoveragePasses(result)) process.exitCode = 2;
  } catch {
    console.error("Unable to compare frozen source evidence.");
    process.exitCode = 1;
  }
}
