import { SQL, type TransactionSQL } from "bun";
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { foldAndAnalyzeOnline } from "../generations/perf";
import { verifyRestoredProjections, type ProjectionVerificationReport } from "../../../scripts/engine-restore-projections";

const BACKUP_MANIFEST_FORMAT = "stoke-pg-dr-backup-v1";
const PG_DOCKER_IMAGE = process.env.STOKE_PG_IMAGE || "postgres:16-alpine";

export interface TableDigest {
  rows: number;
  digest: string;
}

export interface ResourceTypeDigest {
  currentCount: number;
  deletedCount: number;
  currentDigest: string;
  historyCount: number;
  historyDigest: string;
}

export interface ScopeDigest {
  resourceCount: number;
  revisionCount: number;
  digest: string;
}

export interface DbChecksumSnapshot {
  capturedAt: string;
  schema: TableDigest;
  rlsPolicies: TableDigest;
  drafts: TableDigest;
  tables: Record<string, TableDigest>;
  resourceTypes: Record<string, ResourceTypeDigest>;
  scopes: Record<string, ScopeDigest>;
  overallDigest: string;
}

export interface BackupFileEntry {
  path: string;
  bytes: number;
  sha256: string;
}

export interface BackupManifest {
  format: typeof BACKUP_MANIFEST_FORMAT;
  createdAt: string;
  pgFormat: "custom" | "directory";
  dumpEntry: string;
  files: BackupFileEntry[];
  checksum: DbChecksumSnapshot;
}

export interface ParityMismatch {
  category: "schema" | "rlsPolicies" | "drafts" | "table" | "resourceType" | "scope" | "overall";
  name: string;
  source: unknown;
  target: unknown;
}

export interface ParityComparison {
  ok: boolean;
  overallMatch: boolean;
  sourceOverallDigest: string;
  targetOverallDigest: string;
  tablesChecked: number;
  resourceTypesChecked: number;
  scopesChecked: number;
  mismatches: ParityMismatch[];
  tables: Array<{
    table: string;
    sourceRows: number | null;
    targetRows: number | null;
    sourceDigest: string | null;
    targetDigest: string | null;
    match: boolean;
  }>;
  resourceTypes: Array<{
    resourceType: string;
    sourceCurrent: number | null;
    targetCurrent: number | null;
    sourceHistory: number | null;
    targetHistory: number | null;
    match: boolean;
  }>;
  scopes: Array<{
    scope: string;
    sourceResources: number | null;
    targetResources: number | null;
    sourceRevisions: number | null;
    targetRevisions: number | null;
    match: boolean;
  }>;
}

// Explicit deterministic orderings for all Stoke core, derived, RLS, and operational tables.
const KNOWN_TABLE_ORDER: Record<string, string> = {
  resource: "key",
  revision: "key, version",
  attachment_blob: "sha256",
  index_head: "slot, key",
  indexed_term: "slot, key, code, ordinal",
  resource_owner_task: "key",
  receipt: 'operation collate "C"',
  outbox: "key, version",
  decision_guard: "singleton",
  authority_member: "key, person",
  authority_policy: "key",
  composition_header: "key",
  composition_listing: "slot, key",
  task_listing: "slot, key",
  appointment_listing: "slot, key",
  text_listing: "slot, key, ordinal",
  current_reference: "target, source_key",
  communication_link: "slot, key, ordinal",
  reference_edge: "slot, key, ordinal",
  event_consumer: 'id collate "C"',
  event_delivery: 'consumer collate "C", key, version',
  agent_tokens: 'id collate "C"',
  subscription_headers: 'sub_id collate "C", owner collate "C"',
};

// Tables covered via specialized semantic digests or scratch-only unlogged tables.
const SPECIAL_TABLES = new Set([
  "binary_store",
  "index_build",
  "index_state",
  "task_count_delta",
  "task_listing_batch",
  "write_gate",
]);

const SCHEMA_QUERY = `
  with relations as (
    select * from pg_catalog.pg_class
    where relnamespace = 'public'::regnamespace and relkind = 'r'
  )
  select 'table' as kind, relname::text as name,
    row(relpersistence, relrowsecurity, relforcerowsecurity)::text as detail
  from relations
  union all
  select 'column', relname || '.' || attname,
    row(format_type(atttypid, atttypmod), attnotnull, attgenerated, attcollation::regcollation,
      pg_get_expr(adbin, adrelid))::text
  from relations r
  join pg_catalog.pg_attribute a on a.attrelid = r.oid
  left join pg_catalog.pg_attrdef d on d.adrelid = r.oid and d.adnum = a.attnum
  where attnum > 0 and not attisdropped
  union all
  select 'index', relname::text,
    row(indisvalid, indisready, indislive, pg_get_indexdef(indexrelid))::text
  from relations join pg_catalog.pg_index on indrelid = oid
  union all
  select 'constraint', relname || '.' || conname,
    row(convalidated, pg_get_constraintdef(c.oid))::text
  from relations r join pg_catalog.pg_constraint c on conrelid = r.oid
  union all
  select 'trigger', relname || '.' || tgname,
    row(tgenabled, pg_get_triggerdef(t.oid))::text
  from relations r join pg_catalog.pg_trigger t on tgrelid = r.oid
  where not tgisinternal
  union all
  select 'policy', tablename || '.' || policyname,
    row(permissive, roles, cmd, qual, with_check)::text
  from pg_catalog.pg_policies
  where schemaname = 'public'
  order by 1, 2, 3
`;

const RLS_POLICY_QUERY = `
  select 'rls_flag' as kind, relname::text as name,
    row(relrowsecurity, relforcerowsecurity)::text as detail
  from pg_catalog.pg_class
  where relnamespace = 'public'::regnamespace and relkind = 'r'
  union all
  select 'policy', tablename || '.' || policyname,
    row(permissive, roles, cmd, qual, with_check)::text
  from pg_catalog.pg_policies
  where schemaname = 'public'
  order by 1, 2, 3
`;

const TASK_COUNTS_QUERY = `
  select
    slot = (select active from public.index_state) as active,
    scope,
    trackers,
    statuses,
    business_status::text as codes,
    workgroups,
    specifications,
    sum(weight)::bigint as weight
  from public.task_count_delta
  group by slot, scope, trackers, statuses, business_status, workgroups, specifications
  having sum(weight) <> 0
  order by 1, 2, 3, 4, 5, 6, 7
`;

const DRAFTS_QUERY = `
  select r.key, r.scope, r.current_version, r.deleted, v.body, v.recorded
  from public.resource r
  join public.revision v on v.key = r.key and v.version = r.current_version
  where r.kind = 'Composition'
    and (
      r.key like 'Composition/%-draft'
      or (v.body is not null and v.body::jsonb->>'status' = 'preliminary')
    )
  order by r.key
`;

let cursorCounter = 0;

async function fingerprintQuery(tx: TransactionSQL, query: string): Promise<TableDigest> {
  const curName = `dr_parity_${++cursorCounter}`;
  await tx.unsafe(`declare ${curName} no scroll cursor for select sha256(record_send(t)) as digest from (${query}) t`);
  const hash = createHash("sha256");
  let rows = 0;
  try {
    for (;;) {
      const batch = await tx.unsafe(`fetch forward 8192 from ${curName}`);
      for (const row of batch) hash.update(row.digest);
      rows += batch.length;
      if (batch.length < 8192) break;
    }
  } finally {
    await tx.unsafe(`close ${curName}`);
  }
  return { rows, digest: hash.digest("hex") };
}

function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function sqlLiteral(val: string): string {
  return "'" + val.replaceAll("'", "''") + "'";
}

/**
 * Compute a deterministic, snapshot-consistent per-table, per-resource-type,
 * per-scope, draft, RLS, and schema SHA-256 checksum across a Stoke PostgreSQL database.
 */
export async function computeDbChecksum(db: SQL): Promise<DbChecksumSnapshot> {
  return db.begin("isolation level repeatable read read only", async (tx) => {
    await tx`set local row_security=off`;
    await tx`set local search_path=pg_catalog,public`;
    await tx`set local timezone='UTC'`;

    const schema = await fingerprintQuery(tx, SCHEMA_QUERY);
    const rlsPolicies = await fingerprintQuery(tx, RLS_POLICY_QUERY);
    const drafts = await fingerprintQuery(tx, DRAFTS_QUERY);

    const tables: Record<string, TableDigest> = {};

    const colRows = (await tx`
      select c.relname, a.attname
      from pg_catalog.pg_class c
      join pg_catalog.pg_attribute a on a.attrelid = c.oid
      where c.relnamespace = 'public'::regnamespace
        and c.relkind = 'r'
        and a.attnum > 0
        and not a.attisdropped
      order by c.relname, a.attname collate "C"
    `) as { relname: string; attname: string }[];

    const colsByTable = new Map<string, string[]>();
    for (const r of colRows) {
      const list = colsByTable.get(r.relname) ?? [];
      list.push(r.attname);
      colsByTable.set(r.relname, list);
    }

    if (colsByTable.has("binary_store")) {
      tables.binary_store = await fingerprintQuery(tx, "select singleton from public.binary_store order by singleton");
    }
    if (colsByTable.has("index_build") && colsByTable.has("index_state")) {
      tables.index_build = await fingerprintQuery(
        tx,
        `select definition, slot = active as active, previous is null, building is null, job is null
         from public.index_build cross join public.index_state
         order by definition, 2, 3, 4, 5`,
      );
    }

    const allTables = [...colsByTable.keys()].sort();
    for (const name of allTables) {
      if (SPECIAL_TABLES.has(name)) continue;
      if (!/^[a-z_][a-z0-9_]*$/.test(name)) {
        throw new Error(`Unexpected table identifier in public schema: ${name}`);
      }
      const fields = colsByTable.get(name)!;
      const projection = fields
        .filter((f) => !(name === "revision" && f === "written_by") && !(name === "event_delivery" && f === "available_at"))
        .map((f) => {
          if (f === "slot") return "slot = (select active from public.index_state) as active";
          if (f === "business_status") return "business_status::text as codes";
          return `"${f}"`;
        });
      const sortExpr = KNOWN_TABLE_ORDER[name] ?? projection.map((_, i) => String(i + 1)).join(", ");
      tables[name] = await fingerprintQuery(
        tx,
        `select ${projection.join(", ")} from public."${name}" order by ${sortExpr}`,
      );
    }

    // Logical grouped task_counts parity (invariant under task_count_delta compaction).
    if (colsByTable.has("task_count_delta")) {
      tables.task_counts = await fingerprintQuery(tx, TASK_COUNTS_QUERY);
    }

    // Alias resource_history to revision for operational clarity.
    if (tables.revision) {
      tables.resource_history = { ...tables.revision };
    }

    // Per-FHIR-resourceType current head + full history digests.
    const resourceTypes: Record<string, ResourceTypeDigest> = {};
    const kindRows = (await tx`
      select distinct kind collate "C" as kind from public.resource order by 1
    `) as { kind: string }[];
    for (const { kind } of kindRows) {
      const lit = sqlLiteral(kind);
      const [delRow] = await tx`select count(*)::bigint as n from public.resource where kind = ${kind} and deleted`;
      const cur = await fingerprintQuery(
        tx,
        `select r.key, r.scope, r.current_version, r.deleted, v.body, v.recorded
         from public.resource r
         join public.revision v on v.key = r.key and v.version = r.current_version
         where r.kind = ${lit}
         order by r.key`,
      );
      const hist = await fingerprintQuery(
        tx,
        `select v.key, v.scope, v.version, v.body, v.recorded
         from public.revision v
         join public.resource r on r.key = v.key
         where r.kind = ${lit}
         order by v.key, v.version`,
      );
      resourceTypes[kind] = {
        currentCount: cur.rows,
        deletedCount: Number(delRow?.n ?? 0),
        currentDigest: cur.digest,
        historyCount: hist.rows,
        historyDigest: hist.digest,
      };
    }

    // Per-scope counts + digests (public, restricted, authority, identity-*, user:*, space scopes, etc.).
    const scopes: Record<string, ScopeDigest> = {};
    const scopeRows = (await tx`
      select distinct scope collate "C" as scope from public.resource order by 1
    `) as { scope: string }[];
    for (const { scope } of scopeRows) {
      const lit = sqlLiteral(scope);
      const [revCountRow] = await tx`select count(*)::bigint as n from public.revision where scope = ${scope}`;
      const fp = await fingerprintQuery(
        tx,
        `select r.key, r.kind, r.current_version, r.deleted, v.body, v.recorded
         from public.resource r
         join public.revision v on v.key = r.key and v.version = r.current_version
         where r.scope = ${lit}
         order by r.key`,
      );
      scopes[scope] = {
        resourceCount: fp.rows,
        revisionCount: Number(revCountRow?.n ?? 0),
        digest: fp.digest,
      };
    }

    const canonicalPayload = JSON.stringify({
      schema,
      rlsPolicies,
      drafts,
      tables,
      resourceTypes,
      scopes,
    });
    const overallDigest = sha256Hex(canonicalPayload);

    return {
      capturedAt: new Date().toISOString(),
      schema,
      rlsPolicies,
      drafts,
      tables,
      resourceTypes,
      scopes,
      overallDigest,
    };
  });
}

/**
 * Compare two `DbChecksumSnapshot` objects and return an exhaustive parity report.
 */
export function compareChecksums(source: DbChecksumSnapshot, target: DbChecksumSnapshot): ParityComparison {
  const mismatches: ParityMismatch[] = [];

  if (source.schema.rows !== target.schema.rows || source.schema.digest !== target.schema.digest) {
    mismatches.push({ category: "schema", name: "schema", source: source.schema, target: target.schema });
  }
  if (source.rlsPolicies.rows !== target.rlsPolicies.rows || source.rlsPolicies.digest !== target.rlsPolicies.digest) {
    mismatches.push({ category: "rlsPolicies", name: "rlsPolicies", source: source.rlsPolicies, target: target.rlsPolicies });
  }
  if (source.drafts.rows !== target.drafts.rows || source.drafts.digest !== target.drafts.digest) {
    mismatches.push({ category: "drafts", name: "drafts", source: source.drafts, target: target.drafts });
  }

  const allTables = [...new Set([...Object.keys(source.tables), ...Object.keys(target.tables)])].sort();
  const tables = allTables.map((table) => {
    const s = source.tables[table];
    const t = target.tables[table];
    const match = Boolean(s && t && s.rows === t.rows && s.digest === t.digest);
    if (!match) mismatches.push({ category: "table", name: table, source: s ?? null, target: t ?? null });
    return {
      table,
      sourceRows: s?.rows ?? null,
      targetRows: t?.rows ?? null,
      sourceDigest: s?.digest ?? null,
      targetDigest: t?.digest ?? null,
      match,
    };
  });

  const allTypes = [...new Set([...Object.keys(source.resourceTypes), ...Object.keys(target.resourceTypes)])].sort();
  const resourceTypes = allTypes.map((resourceType) => {
    const s = source.resourceTypes[resourceType];
    const t = target.resourceTypes[resourceType];
    const match = Boolean(
      s &&
        t &&
        s.currentCount === t.currentCount &&
        s.deletedCount === t.deletedCount &&
        s.currentDigest === t.currentDigest &&
        s.historyCount === t.historyCount &&
        s.historyDigest === t.historyDigest,
    );
    if (!match) mismatches.push({ category: "resourceType", name: resourceType, source: s ?? null, target: t ?? null });
    return {
      resourceType,
      sourceCurrent: s?.currentCount ?? null,
      targetCurrent: t?.currentCount ?? null,
      sourceHistory: s?.historyCount ?? null,
      targetHistory: t?.historyCount ?? null,
      match,
    };
  });

  const allScopes = [...new Set([...Object.keys(source.scopes), ...Object.keys(target.scopes)])].sort();
  const scopes = allScopes.map((scope) => {
    const s = source.scopes[scope];
    const t = target.scopes[scope];
    const match = Boolean(
      s && t && s.resourceCount === t.resourceCount && s.revisionCount === t.revisionCount && s.digest === t.digest,
    );
    if (!match) mismatches.push({ category: "scope", name: scope, source: s ?? null, target: t ?? null });
    return {
      scope,
      sourceResources: s?.resourceCount ?? null,
      targetResources: t?.resourceCount ?? null,
      sourceRevisions: s?.revisionCount ?? null,
      targetRevisions: t?.revisionCount ?? null,
      match,
    };
  });

  const overallMatch = source.overallDigest === target.overallDigest;
  if (!overallMatch && mismatches.length === 0) {
    mismatches.push({
      category: "overall",
      name: "overallDigest",
      source: source.overallDigest,
      target: target.overallDigest,
    });
  }

  return {
    ok: mismatches.length === 0 && overallMatch,
    overallMatch,
    sourceOverallDigest: source.overallDigest,
    targetOverallDigest: target.overallDigest,
    tablesChecked: tables.length,
    resourceTypesChecked: resourceTypes.length,
    scopesChecked: scopes.length,
    mismatches,
    tables,
    resourceTypes,
    scopes,
  };
}

function parsePgConn(dsn: string) {
  const u = new URL(dsn);
  if (!/^postgres(ql)?:$/.test(u.protocol)) {
    throw new Error(`Invalid PostgreSQL URL protocol: ${u.protocol}`);
  }
  const dbName = decodeURIComponent(u.pathname.replace(/^\//, ""));
  if (!dbName) throw new Error("PostgreSQL URL must specify a database name");
  return {
    host: u.hostname || "127.0.0.1",
    port: u.port || "5432",
    user: decodeURIComponent(u.username || "postgres"),
    password: decodeURIComponent(u.password || ""),
    dbName,
    href: u.href,
  };
}

async function runPgTool(
  tool: "pg_dump" | "pg_restore",
  dsn: string,
  backupDir: string,
  toolArgs: string[],
): Promise<void> {
  const conn = parsePgConn(dsn);
  const absDir = resolve(backupDir);
  const nativeBin = Bun.which(tool);
  const baseArgs = ["-h", conn.host, "-p", conn.port, "-U", conn.user];

  if (nativeBin) {
    const proc = Bun.spawn([nativeBin, ...baseArgs, ...toolArgs], {
      env: { ...process.env, PGPASSWORD: conn.password },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
    if (code !== 0) {
      throw new Error(`${tool} failed (exit ${code}): ${stderr.trim()}`);
    }
    return;
  }

  // Fallback to postgres:16-alpine container with host networking when native pg_dump/pg_restore is absent.
  const dockerBin = Bun.which("docker");
  if (!dockerBin) {
    throw new Error(`Neither ${tool} nor docker is available on PATH`);
  }
  const uid = process.getuid?.();
  const gid = process.getgid?.();
  const userFlag = uid !== undefined && gid !== undefined ? ["--user", `${uid}:${gid}`] : [];
  const mappedArgs = toolArgs.map((arg) => (arg.startsWith(absDir) ? "/backup" + arg.slice(absDir.length) : arg));
  const dockerArgs = [
    dockerBin,
    "run",
    "--rm",
    "--network",
    "host",
    ...userFlag,
    "-v",
    `${absDir}:/backup`,
    "-e",
    `PGPASSWORD=${conn.password}`,
    PG_DOCKER_IMAGE,
    tool,
    ...baseArgs,
    ...mappedArgs,
  ];
  const proc = Bun.spawn(dockerArgs, { stdout: "pipe", stderr: "pipe" });
  const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
  if (code !== 0) {
    throw new Error(`${tool} (via ${PG_DOCKER_IMAGE}) failed (exit ${code}): ${stderr.trim()}`);
  }
}

async function hashFilesRecursive(rootDir: string, entryName: string): Promise<BackupFileEntry[]> {
  const target = join(rootDir, entryName);
  const st = await stat(target);
  if (st.isFile()) {
    const buf = await readFile(target);
    return [{ path: entryName, bytes: buf.byteLength, sha256: sha256Hex(buf) }];
  }
  const out: BackupFileEntry[] = [];
  async function walk(rel: string) {
    const full = join(rootDir, rel);
    const items = (await readdir(full)).sort();
    for (const item of items) {
      const nextRel = join(rel, item);
      const itemStat = await stat(join(rootDir, nextRel));
      if (itemStat.isDirectory()) {
        await walk(nextRel);
      } else if (itemStat.isFile()) {
        const buf = await readFile(join(rootDir, nextRel));
        out.push({ path: nextRel, bytes: buf.byteLength, sha256: sha256Hex(buf) });
      }
    }
  }
  await walk(entryName);
  return out;
}

export async function runBackup(opts: {
  backupDir: string;
  sourceUrl: string;
  format?: "custom" | "directory";
}): Promise<BackupManifest> {
  const format = opts.format ?? "custom";
  const absDir = resolve(opts.backupDir);
  await mkdir(absDir, { recursive: true });

  const conn = parsePgConn(opts.sourceUrl);
  const dumpEntry = format === "custom" ? "database.dump" : "database.dir";
  const dumpTarget = join(absDir, dumpEntry);

  const db = new SQL(conn.href, { max: 2, idleTimeout: 0 });
  let checksum: DbChecksumSnapshot;
  try {
    checksum = await computeDbChecksum(db);
  } finally {
    await db.close();
  }

  const dumpArgs =
    format === "custom"
      ? ["-Fc", "--no-owner", "-f", dumpTarget, "-d", conn.dbName]
      : ["-Fd", "--no-owner", "-f", dumpTarget, "-d", conn.dbName];

  await runPgTool("pg_dump", conn.href, absDir, dumpArgs);

  const files = await hashFilesRecursive(absDir, dumpEntry);
  const manifest: BackupManifest = {
    format: BACKUP_MANIFEST_FORMAT,
    createdAt: new Date().toISOString(),
    pgFormat: format,
    dumpEntry,
    files,
    checksum,
  };
  await writeFile(join(absDir, "backup-manifest.json"), JSON.stringify(manifest, null, 2) + "\n", "utf8");
  return manifest;
}

export interface RestoreResult {
  ok: boolean;
  manifestVerified: boolean;
  projections: ProjectionVerificationReport;
  parity: ParityComparison;
  targetChecksum: DbChecksumSnapshot;
}

export async function runRestore(opts: { backupDir: string; targetUrl: string }): Promise<RestoreResult> {
  const absDir = resolve(opts.backupDir);
  const manifestPath = join(absDir, "backup-manifest.json");
  const manifest: BackupManifest = JSON.parse(await readFile(manifestPath, "utf8"));
  if (manifest.format !== BACKUP_MANIFEST_FORMAT) {
    throw new Error(`Unsupported backup manifest format: ${manifest.format}`);
  }

  // Verify dump archive integrity before restoring.
  const actualFiles = await hashFilesRecursive(absDir, manifest.dumpEntry);
  if (
    actualFiles.length !== manifest.files.length ||
    actualFiles.some(
      (f, i) =>
        f.path !== manifest.files[i].path ||
        f.bytes !== manifest.files[i].bytes ||
        f.sha256 !== manifest.files[i].sha256,
    )
  ) {
    throw new Error("Backup archive SHA-256 verification failed before restore");
  }

  const conn = parsePgConn(opts.targetUrl);
  const db = new SQL(conn.href, { max: 2, idleTimeout: 0 });
  try {
    // Ensure required NOLOGIN role `engine_reader` exists on the target cluster before pg_restore grants.
    await db.unsafe(`
      do $$
      begin
        if not exists (select from pg_roles where rolname = 'engine_reader') then
          create role engine_reader nologin;
        end if;
      end $$
    `);
  } finally {
    await db.close();
  }

  const dumpTarget = join(absDir, manifest.dumpEntry);
  const restoreArgs = [
    "--no-owner",
    "--exit-on-error",
    "-d",
    conn.dbName,
    dumpTarget,
  ];
  await runPgTool("pg_restore", conn.href, absDir, restoreArgs);

  const verifyDb = new SQL(conn.href, { max: 2, idleTimeout: 0 });
  try {
    await foldAndAnalyzeOnline(verifyDb);
    const projections = await verifyRestoredProjections(verifyDb);
    const targetChecksum = await computeDbChecksum(verifyDb);
    const parity = compareChecksums(manifest.checksum, targetChecksum);
    return {
      ok: projections.ok && parity.ok,
      manifestVerified: true,
      projections,
      parity,
      targetChecksum,
    };
  } finally {
    await verifyDb.close();
  }
}

export interface SmokeCheckItem {
  name: string;
  path: string;
  actor?: string;
  bearer?: boolean;
  sourceStatus?: number;
  targetStatus: number;
  match: boolean;
  detail?: string;
}

export interface SmokeCheckReport {
  ok: boolean;
  checks: SmokeCheckItem[];
}

function normalizeFhirPayload(text: string, origin: string): string {
  // Strip origin-specific port/host differences in Bundle link URLs & fullUrls while comparing semantic content.
  const escaped = origin.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return text.replace(new RegExp(escaped, "g"), "http://SMOKE_ORIGIN");
}

export interface SmokeQuerySpec {
  name: string;
  path: string;
  actor?: string;
  headers?: Record<string, string>;
  expectStatus?: number;
}

/**
 * Execute live HTTP/FHIR smoke queries against a restored Stoke server (and optionally
 * compare every status code and normalized response body against a source Stoke server).
 */
export async function runLiveHttpSmoke(opts: {
  targetOrigin: string;
  sourceOrigin?: string;
  queries?: SmokeQuerySpec[];
}): Promise<SmokeCheckReport> {
  const defaultQueries: SmokeQuerySpec[] = [
    { name: "metadata", path: "/fhir/metadata", expectStatus: 200 },
    { name: "tasks_by_updated", path: "/fhir/Task?_sort=-_lastUpdated&_count=50&_total=accurate", expectStatus: 200 },
    { name: "tasks_by_modified", path: "/fhir/Task?_sort=-modified&_count=50&_total=accurate", expectStatus: 200 },
    { name: "appointments", path: "/fhir/Appointment?_count=50&_total=accurate", expectStatus: 200 },
    { name: "compositions", path: "/fhir/Composition?_count=50&_total=accurate", expectStatus: 200 },
    { name: "documents", path: "/fhir/DocumentReference?_count=50&_total=accurate", expectStatus: 200 },
    { name: "practitioners", path: "/fhir/Practitioner?_count=50&_total=accurate", expectStatus: 200 },
    { name: "groups", path: "/fhir/Group?_count=50&_total=accurate", expectStatus: 200 },
  ];
  const queries = opts.queries ?? defaultQueries;
  const checks: SmokeCheckItem[] = [];

  for (const q of queries) {
    const headers: Record<string, string> = {
      accept: "application/fhir+json, application/json",
      ...(q.actor ? { "x-stoke-acting-as": q.actor } : {}),
      ...(q.headers ?? {}),
    };
    const tRes = await fetch(opts.targetOrigin + q.path, { headers, redirect: "manual" });
    const tBody = normalizeFhirPayload(await tRes.text(), opts.targetOrigin);

    if (opts.sourceOrigin) {
      const sRes = await fetch(opts.sourceOrigin + q.path, { headers, redirect: "manual" });
      const sBody = normalizeFhirPayload(await sRes.text(), opts.sourceOrigin);
      const statusOk = sRes.status === tRes.status && (q.expectStatus === undefined || tRes.status === q.expectStatus);
      const bodyOk = sBody === tBody;
      checks.push({
        name: q.name,
        path: q.path,
        actor: q.actor,
        bearer: Boolean(headers.authorization),
        sourceStatus: sRes.status,
        targetStatus: tRes.status,
        match: statusOk && bodyOk,
        detail: !statusOk
          ? `status mismatch (source=${sRes.status}, target=${tRes.status})`
          : !bodyOk
            ? `response body diverged (sourceLen=${sBody.length}, targetLen=${tBody.length})`
            : undefined,
      });
    } else {
      const expected = q.expectStatus ?? 200;
      const match = tRes.status === expected;
      checks.push({
        name: q.name,
        path: q.path,
        actor: q.actor,
        bearer: Boolean(headers.authorization),
        targetStatus: tRes.status,
        match,
        detail: match ? undefined : `expected status ${expected}, got ${tRes.status}`,
      });
    }
  }

  return { ok: checks.every((c) => c.match), checks };
}

export async function runVerify(opts: {
  sourceUrl: string;
  targetUrl: string;
  sourceOrigin?: string;
  targetOrigin?: string;
}): Promise<{
  ok: boolean;
  parity: ParityComparison;
  projections: ProjectionVerificationReport;
  smoke?: SmokeCheckReport;
}> {
  const srcDb = new SQL(parsePgConn(opts.sourceUrl).href, { max: 2, idleTimeout: 0 });
  const dstDb = new SQL(parsePgConn(opts.targetUrl).href, { max: 2, idleTimeout: 0 });
  try {
    const [sourceChecksum, targetChecksum, projections] = await Promise.all([
      computeDbChecksum(srcDb),
      computeDbChecksum(dstDb),
      verifyRestoredProjections(dstDb),
    ]);
    const parity = compareChecksums(sourceChecksum, targetChecksum);
    const smoke = opts.targetOrigin
      ? await runLiveHttpSmoke({ targetOrigin: opts.targetOrigin, sourceOrigin: opts.sourceOrigin })
      : undefined;
    return {
      ok: parity.ok && projections.ok && (smoke ? smoke.ok : true),
      parity,
      projections,
      smoke,
    };
  } finally {
    await Promise.all([srcDb.close().catch(() => {}), dstDb.close().catch(() => {})]);
  }
}

export function sanitizeDsn(dsn: string): string {
  try {
    const u = new URL(dsn);
    if (u.password) u.password = "***";
    return u.href;
  } catch {
    return basename(dsn);
  }
}
