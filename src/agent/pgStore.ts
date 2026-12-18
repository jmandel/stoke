// Native PostgreSQL storage for agent tokens (R6): replaces the dual FHIR Basic+Device
// representation, 30 s JS cache, `revokedHere` race Set, and async If-Match `lastUsed` PUT loop
// with one indexed `public.agent_tokens` table.
import type { SQL } from "bun";
import { createIndexConcurrently, withLockTimeoutRetry } from "../engine/generations/online";
import { tokenState, type Scope, type TokenRecord } from "./model";

export interface AgentTokenStore {
  ensureTable(): Promise<void>;
  accepts?: (scope: Scope) => boolean;
  get(id: string): Promise<TokenRecord | undefined>;
  listByOwner(owner: string): Promise<TokenRecord[]>;
  create(record: TokenRecord, ownerName: string): Promise<TokenRecord>;
  revoke(id: string, owner: string): Promise<TokenRecord | undefined>;
  revokeAll(owner: string): Promise<number>;
  touchLastUsed(id: string, minIntervalMs?: number): Promise<void>;
}

interface AgentTokenRow {
  id: string;
  device: string;
  owner: string;
  label: string;
  scope: string;
  secret_hash: string;
  created_at: Date | string;
  expires_at: Date | string;
  last_used_at: Date | string | null;
  revoked_at: Date | string | null;
}

const iso = (v: Date | string | null | undefined): string | undefined =>
  v == null ? undefined : v instanceof Date ? v.toISOString() : new Date(v).toISOString();

export function rowToTokenRecord(row: AgentTokenRow): TokenRecord {
  return {
    id: row.id,
    device: row.device,
    owner: row.owner,
    label: row.label,
    scope: row.scope,
    secretHash: row.secret_hash,
    created: iso(row.created_at) ?? "",
    expires: iso(row.expires_at) ?? "",
    ...(row.last_used_at ? { lastUsed: iso(row.last_used_at) } : {}),
    ...(row.revoked_at ? { revoked: iso(row.revoked_at) } : {}),
    versionId: "pg",
  };
}

export async function ensureAgentTokensTable(db: SQL): Promise<void> {
  await withLockTimeoutRetry(db, async (tx) => {
    await tx`
      create table if not exists public.agent_tokens (
        id text primary key,
        device text not null unique,
        owner text not null,
        label text not null,
        scope text not null,
        secret_hash text not null,
        created_at timestamptz not null default now(),
        expires_at timestamptz not null,
        last_used_at timestamptz,
        revoked_at timestamptz
      )
    `;
    // Grant read access to runtime roles (both static engine_* and randomized withRuntimeRoles workflow/writer roles).
    await tx.unsafe(`
      do $$
      declare role_name text;
      begin
        for role_name in
          select distinct r.rolname
          from pg_roles r
          where r.rolname in ('engine_workflow', 'engine_writer', 'engine_reader')
             or r.rolname in (
               select unnest(p.roles)::text
               from pg_policies p
               where p.schemaname = 'public' and p.tablename = 'receipt' and p.policyname = 'workflow_receipts'
             )
             or r.rolname in (
               select g.grantee::text
               from information_schema.role_table_grants g
               where g.table_schema = 'public' and g.table_name = 'receipt' and g.privilege_type = 'SELECT'
             )
        loop
          execute format('grant select, update (last_used_at) on public.agent_tokens to %I', role_name);
        end loop;
      end $$
    `);
  });
  await createIndexConcurrently(db, {
    name: "agent_tokens_owner_idx",
    createSql: `create index concurrently if not exists agent_tokens_owner_idx
      on public.agent_tokens (owner, created_at desc)`,
  });
}

export function pgAgentTokenStore(
  db: SQL,
  opts?: { accepts?: (scope: Scope) => boolean },
): AgentTokenStore {
  let ensured: Promise<void> | undefined;
  const ensureTable = () =>
    (ensured ??= ensureAgentTokensTable(db).catch((e) => {
      ensured = undefined;
      throw e;
    }));

  return {
    ensureTable,
    accepts: opts?.accepts,
    async get(id: string) {
      await ensureTable();
      const [row] = await db`
        select id, device, owner, label, scope, secret_hash, created_at, expires_at, last_used_at, revoked_at
        from public.agent_tokens
        where id = ${id}
      `;
      return row ? rowToTokenRecord(row as AgentTokenRow) : undefined;
    },
    async listByOwner(owner: string) {
      await ensureTable();
      const rows = await db`
        select id, device, owner, label, scope, secret_hash, created_at, expires_at, last_used_at, revoked_at
        from public.agent_tokens
        where owner = ${owner}
        order by created_at desc, id
      `;
      return (rows as AgentTokenRow[]).map(rowToTokenRecord);
    },
    async create(record: TokenRecord) {
      await ensureTable();
      const [row] = await db`
        insert into public.agent_tokens (
          id, device, owner, label, scope, secret_hash, created_at, expires_at, last_used_at, revoked_at
        ) values (
          ${record.id},
          ${record.device},
          ${record.owner},
          ${record.label},
          ${record.scope},
          ${record.secretHash ?? ""},
          ${record.created}::timestamptz,
          ${record.expires}::timestamptz,
          ${record.lastUsed ?? null}::timestamptz,
          ${record.revoked ?? null}::timestamptz
        )
        returning id, device, owner, label, scope, secret_hash, created_at, expires_at, last_used_at, revoked_at
      `;
      return rowToTokenRecord(row as AgentTokenRow);
    },
    async revoke(id: string, owner: string) {
      await ensureTable();
      const [row] = await db`
        update public.agent_tokens
        set revoked_at = coalesce(revoked_at, now())
        where id = ${id} and owner = ${owner}
        returning id, device, owner, label, scope, secret_hash, created_at, expires_at, last_used_at, revoked_at
      `;
      return row ? rowToTokenRecord(row as AgentTokenRow) : undefined;
    },
    async revokeAll(owner: string) {
      await ensureTable();
      const rows = await db`
        update public.agent_tokens
        set revoked_at = now()
        where owner = ${owner} and revoked_at is null and expires_at > now()
        returning id
      `;
      return rows.length;
    },
    async touchLastUsed(id: string, minIntervalMs = 10 * 60_000) {
      await ensureTable();
      await db`
        update public.agent_tokens
        set last_used_at = now()
        where id = ${id}
          and revoked_at is null
          and (last_used_at is null or last_used_at < now() - (${minIntervalMs} * interval '1 millisecond'))
      `;
    },
  };
}

/** In-memory AgentTokenStore implementation for unit tests. */
export function memoryAgentTokenStore(opts?: { accepts?: (scope: Scope) => boolean }): AgentTokenStore {
  const rows = new Map<string, TokenRecord>();
  return {
    async ensureTable() {},
    accepts: opts?.accepts,
    async get(id) {
      const r = rows.get(id);
      return r ? { ...r } : undefined;
    },
    async listByOwner(owner) {
      return [...rows.values()]
        .filter((r) => r.owner === owner)
        .sort((a, b) => b.created.localeCompare(a.created))
        .map((r) => ({ ...r }));
    },
    async create(record) {
      const stored = { ...record, versionId: "pg" };
      rows.set(record.id, stored);
      return { ...stored };
    },
    async revoke(id, owner) {
      const cur = rows.get(id);
      if (!cur || cur.owner !== owner) return undefined;
      if (!cur.revoked) cur.revoked = new Date().toISOString();
      return { ...cur };
    },
    async revokeAll(owner) {
      const now = Date.now();
      let count = 0;
      for (const cur of rows.values()) {
        if (cur.owner === owner && tokenState(cur, now) === "active") {
          cur.revoked = new Date(now).toISOString();
          count++;
        }
      }
      return count;
    },
    async touchLastUsed(id, minIntervalMs = 10 * 60_000) {
      const cur = rows.get(id);
      if (!cur || cur.revoked) return;
      const now = Date.now();
      if (!cur.lastUsed || now - Date.parse(cur.lastUsed) >= minIntervalMs) {
        cur.lastUsed = new Date(now).toISOString();
      }
    },
  };
}
