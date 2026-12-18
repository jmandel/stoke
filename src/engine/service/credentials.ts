import type { SQL, TransactionSQL } from "bun";
import { timingSafeEqual } from "node:crypto";
import type { Agent } from "../../agent/server";
import { basicToToken, isTokenBasic, parseScope, SYS_AGENT_TOKEN, tokenState, type TokenRecord } from "../../agent/model";
import { ensureAgentTokensTable, rowToTokenRecord } from "../../agent/pgStore";
import { draftIdOf, EXT_PAGE, isDraft, isPageResource, pageTypeOf } from "../../wiki/model";
import { authorityScope } from "../access";
import { executeCommand, transaction } from "../commit";
import { SearchError } from "../query";
import { isSubsetted, parseResource, serializeResource } from "../wire";

export const broadScope = (s: string): s is "all-issues" | "account" => s === "all-issues" || s === "account";
const denied = () => new SearchError("Credential unavailable", 401);

async function lookupNativeToken(tx: TransactionSQL, token: string, lock: boolean): Promise<TokenRecord | undefined> {
  const [tbl] = await tx`select to_regclass('public.agent_tokens') is not null as exists`;
  if (!tbl?.exists) return undefined;
  const [row] = await tx.unsafe(
    `select id, device, owner, label, scope, secret_hash, created_at, expires_at, last_used_at, revoked_at
     from public.agent_tokens
     where id = $1 ${lock ? "for share" : ""}`,
    [token],
  );
  return row ? rowToTokenRecord(row) : undefined;
}

export async function credential(tx: TransactionSQL, token: string, proof?: Buffer, lock = false) {
  let record = await lookupNativeToken(tx, token, lock);
  if (!record) {
    const key = "Basic/" + token;
    const [row] = await tx.unsafe(
      `select v.body from resource r join revision v on v.key=r.key and v.version=r.current_version
      where r.key=$1 and r.scope=$2 and not r.deleted ${
        lock ? "for share of r" : ""
      }`,
      [key, authorityScope]
    );
    if (!row) throw denied();
    const basic = parseResource(row.body);
    if (!isTokenBasic(basic)) throw denied();
    record = basicToToken(basic);
    if ((record.scope.startsWith("draft:") || broadScope(record.scope)) && (
      basic.id !== token || basic.modifierExtension || basic.implicitRules || isSubsetted(basic) ||
      basic.author?.reference !== "Practitioner/" + record.owner ||
      basic.subject?.reference !== "Device/" + record.device
    )) throw denied();
  }
  const hash = Buffer.from(record.secretHash ?? "");
  if (
    !hash.length ||
    (proof &&
      (proof.length !== hash.length || !timingSafeEqual(proof, hash))) ||
    !Number.isFinite(Date.parse(record.expires)) ||
    tokenState(record) !== "active"
  )
    throw denied();
  return record;
}

// The public bridge can only edit public wiki records. A private grant held
// by the human must not turn into access through a draft credential.
export async function draftTarget(tx: TransactionSQL, actor: string, pageId: string, lock = false) {
  return (await draftSnapshot(tx, actor, pageId, lock))?.page;
}

async function draftSnapshot(tx: TransactionSQL, actor: string, pageId: string, lock: boolean) {
  const pageKey = "Composition/" + pageId;
  const draftKey = "Composition/" + draftIdOf(pageId);
  if (pageKey === draftKey) return;
  const rows = await tx`select r.key,case when r.scope='public' then v.body end as body
    from resource r join revision v on v.key=r.key and v.version=r.current_version
    where r.key in (${actor},${pageKey},${draftKey}) and not r.deleted
    order by r.key ${lock ? tx`for share of r` : tx``}`;
  if (rows.some((row: any) => !row.body)) return;
  const facts = new Map<string, any>(rows.map((row: any) => [row.key, parseResource(row.body)]));
  const owner = facts.get(actor), page = facts.get(pageKey), draft = facts.get(draftKey);
  if (!owner || owner.resourceType !== "Practitioner" || owner.active === false || owner._active ||
      !isPageResource(page) || isDraft(page) ||
      !(page.status === "final" || page.status === "amended" || (page.status === "preliminary" && !page.section?.length)) ||
      [owner, page, draft].some(r => r && (r.modifierExtension || r.implicitRules || isSubsetted(r)))) return;
  if (draft) {
    const targets = draft.extension?.filter((e: any) => e.url === EXT_PAGE.draftOf);
    if (!isPageResource(draft) || draft.status !== "preliminary" || pageTypeOf(draft) !== pageTypeOf(page) ||
        targets?.length !== 1 || targets[0].valueReference?.reference !== pageKey ||
        draft.subject?.reference !== page.subject?.reference) return;
  }
  return { page, draft, name: owner.name?.[0]?.text || owner.id };
}

/** Issue a native PG agent_tokens row, rechecking draft eligibility in-transaction for draft grants. */
export async function createNativeCredential(db: SQL, actor: string, record: TokenRecord): Promise<TokenRecord> {
  await ensureAgentTokensTable(db);
  const scope = parseScope(record.scope);
  return db.begin("isolation level serializable", async (tx) => {
    if (scope?.kind === "draft") {
      if (!(await draftTarget(tx, actor, scope.id, true))) throw denied();
    }
    const [row] = await tx`
      insert into public.agent_tokens (
        id, device, owner, label, scope, secret_hash, created_at, expires_at, last_used_at, revoked_at
      ) values (
        ${record.id}, ${record.device}, ${record.owner}, ${record.label}, ${record.scope},
        ${record.secretHash ?? ""}, ${record.created}::timestamptz, ${record.expires}::timestamptz,
        ${record.lastUsed ?? null}::timestamptz, ${record.revoked ?? null}::timestamptz
      )
      returning id, device, owner, label, scope, secret_hash, created_at, expires_at, last_used_at, revoked_at
    `;
    return rowToTokenRecord(row);
  });
}

// Legacy FHIR Basic/Device registration (retained for backward compatibility).
export async function registerCredential(db: SQL, actor: string, entry: any[]) {
  const bundle = { resourceType: "Bundle", type: "transaction", entry };
  const writer = { actor, scope: authorityScope };
  const basic = entry.find(e => isTokenBasic(e.resource))?.resource;
  const record = basic && basicToToken(basic);
  const scope = record && parseScope(record.scope);
  if (!record || record.revoked || scope?.kind !== "draft") return transaction(db, writer, bundle);
  const raw = serializeResource(bundle);
  return executeCommand(db, writer, "issue-draft-credential", raw, async tx => {
    if (!await draftTarget(tx, actor, scope.id, true)) throw denied();
    return async () => parseResource(raw);
  });
}

async function activeDevice(tx: TransactionSQL, record: TokenRecord, lock: boolean) {
  // Native PG agent_tokens rows carry device + revoked_at atomically on one row.
  if (record.versionId === "pg") return;
  const actor = "Practitioner/" + record.owner;
  const [row] = await tx`select v.body from resource r join revision v on v.key=r.key and v.version=r.current_version
    where r.key=${"Device/" + record.device} and r.scope=${authorityScope} and not r.deleted
    ${lock ? tx`for share of r` : tx``}`;
  if (!row) throw denied();
  const device = parseResource(row.body);
  if (!record.versionId || device.status !== "active" ||
      device.modifierExtension || device.implicitRules || isSubsetted(device) ||
      !device.identifier?.some((i: any) => i.system === SYS_AGENT_TOKEN && i.value === record.id) ||
      device.note?.[0]?.authorReference?.reference !== actor) throw denied();
}

export async function broadAgent(tx: TransactionSQL, record: TokenRecord, lock = false): Promise<Agent> {
  if (!broadScope(record.scope)) throw new SearchError("A broader grant is required", 403);
  await activeDevice(tx, record, lock);
  const [person] = await tx`select v.body from resource r join revision v on v.key=r.key and v.version=r.current_version
    where r.key=${"Practitioner/" + record.owner} and r.scope='public' and r.kind='Practitioner' and not r.deleted
    ${lock ? tx`for share of r` : tx``}`;
  if (!person) throw denied();
  const owner = parseResource(person.body);
  if (owner.active === false || owner._active || owner.modifierExtension || owner.implicitRules ||
      isSubsetted(owner) || tokenState(record) !== "active") throw denied();
  return { device: record.device, owner: record.owner, label: record.label, scope: { kind: record.scope }, token: record.id };
}

async function checkGrant(tx: TransactionSQL, record: TokenRecord, pageId: string, lock: boolean) {
  if (record.scope !== "draft:" + pageId && record.scope !== "account") throw denied();
  await activeDevice(tx, record, lock);
  const snapshot = await draftSnapshot(tx, "Practitioner/" + record.owner, pageId, lock);
  if (!snapshot || tokenState(record) !== "active") throw denied();
  return snapshot;
}

const versions = new WeakMap<Agent, string>();

export async function authenticateDraft(tx: TransactionSQL, token: string, proof: Buffer, editPage?: string) {
  if (!proof) throw denied();
  const record = await credential(tx, token, proof);
  const grant = record.scope === "account" && editPage
    ? parseScope("draft:" + editPage) : parseScope(record.scope);
  if (grant?.kind === "all-issues" || grant?.kind === "account") {
    await broadAgent(tx, record);
    return;
  }
  if (grant?.kind === "issue") return { issue: record };
  if (grant?.kind !== "draft") throw new SearchError("Unsupported credential", 403);
  const snapshot = await checkGrant(tx, record, grant.id, false);
  const scope = Object.freeze(grant);
  const agent = Object.freeze({ device: record.device, owner: record.owner, label: record.label, scope, token: record.id });
  versions.set(agent, record.versionId!);
  return { practitioner: record.owner, method: "token" as const, agent, snapshot };
}

export async function verifyDraftAgent(tx: TransactionSQL, agent: Agent, pageId: string): Promise<void> {
  const version = versions.get(agent);
  if (!version || agent.scope.kind !== "draft" || agent.scope.id !== pageId) throw denied();
  const current = await credential(tx, agent.token, undefined, true);
  if (current.versionId !== version || current.owner !== agent.owner || current.device !== agent.device) throw denied();
  await checkGrant(tx, current, pageId, true);
}
