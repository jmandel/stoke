// Automated Backup / Restore & Deterministic SHA-256 Checksum Verification CLI for Stoke PG16 clusters.
//
// Usage:
//   bun scripts/engine-backup-verify.ts --backup <dir> [--source-url <url>] [--format custom|directory]
//   bun scripts/engine-backup-verify.ts --restore <dir> --target-url <url> [--smoke]
//   bun scripts/engine-backup-verify.ts --verify --source-url <url> --target-url <url> [--smoke | --smoke-source-origin <url> --smoke-target-origin <url>]
//
// Exit codes:
//   0 — backup/restore/verify succeeded with 100% row-count & SHA-256 parity
//   2 — checksum, projection, or live smoke parity mismatch detected
//   1 — invalid invocation or runtime failure
import {
  compareChecksums,
  computeDbChecksum,
  runBackup,
  runLiveHttpSmoke,
  runRestore,
  runVerify,
} from "../src/engine/recovery/drVerify";
import { startStokeServer } from "../src/e2e/harness";

export { compareChecksums, computeDbChecksum, runBackup, runLiveHttpSmoke, runRestore, runVerify };

interface CliArgs {
  backupDir?: string;
  restoreDir?: string;
  verify: boolean;
  sourceUrl?: string;
  targetUrl?: string;
  format: "custom" | "directory";
  smoke: boolean;
  smokeSourceOrigin?: string;
  smokeTargetOrigin?: string;
}

function usage(): never {
  console.error(
    [
      "Usage:",
      "  bun scripts/engine-backup-verify.ts --backup <dir> [--source-url <url>] [--format custom|directory]",
      "  bun scripts/engine-backup-verify.ts --restore <dir> --target-url <url> [--smoke]",
      "  bun scripts/engine-backup-verify.ts --verify --source-url <url> --target-url <url> [--smoke]",
    ].join("\n"),
  );
  process.exit(1);
}

function parseArgs(argv: string[]): CliArgs {
  const out: CliArgs = { verify: false, format: "custom", smoke: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--backup") {
      out.backupDir = argv[++i];
      if (!out.backupDir) usage();
    } else if (a === "--restore") {
      out.restoreDir = argv[++i];
      if (!out.restoreDir) usage();
    } else if (a === "--verify") {
      out.verify = true;
    } else if (a === "--source-url") {
      out.sourceUrl = argv[++i];
      if (!out.sourceUrl) usage();
    } else if (a === "--target-url") {
      out.targetUrl = argv[++i];
      if (!out.targetUrl) usage();
    } else if (a === "--format") {
      const fmt = argv[++i];
      if (fmt !== "custom" && fmt !== "directory") usage();
      out.format = fmt;
    } else if (a === "--smoke") {
      out.smoke = true;
    } else if (a === "--smoke-source-origin") {
      out.smokeSourceOrigin = argv[++i];
      if (!out.smokeSourceOrigin) usage();
    } else if (a === "--smoke-target-origin") {
      out.smokeTargetOrigin = argv[++i];
      if (!out.smokeTargetOrigin) usage();
    } else if (a === "--help" || a === "-h") {
      usage();
    } else {
      usage();
    }
  }
  if (!out.backupDir && !out.restoreDir && !out.verify) usage();
  return out;
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  const sourceUrl = args.sourceUrl ?? process.env.STOKE_ENGINE_DSN;
  const targetUrl = args.targetUrl ?? process.env.STOKE_TARGET_DSN;
  const start = performance.now();
  const output: Record<string, unknown> = {};
  let ok = true;

  if (args.backupDir) {
    if (!sourceUrl) throw new Error("--backup requires --source-url <url> or STOKE_ENGINE_DSN");
    const manifest = await runBackup({
      backupDir: args.backupDir,
      sourceUrl,
      format: args.format,
    });
    output.backup = {
      dir: args.backupDir,
      format: manifest.pgFormat,
      files: manifest.files,
      overallDigest: manifest.checksum.overallDigest,
      tables: Object.keys(manifest.checksum.tables).length,
      resourceTypes: Object.keys(manifest.checksum.resourceTypes).length,
      scopes: Object.keys(manifest.checksum.scopes).length,
      drafts: manifest.checksum.drafts.rows,
    };
  }

  if (args.restoreDir) {
    if (!targetUrl) throw new Error("--restore requires --target-url <url>");
    const restored = await runRestore({
      backupDir: args.restoreDir,
      targetUrl,
    });
    output.restore = {
      ok: restored.ok,
      manifestVerified: restored.manifestVerified,
      projections: restored.projections,
      parity: restored.parity,
    };
    if (!restored.ok) ok = false;
  }

  if (args.verify) {
    if (!sourceUrl || !targetUrl) {
      throw new Error("--verify requires both --source-url <url> and --target-url <url>");
    }
    const verified = await runVerify({
      sourceUrl,
      targetUrl,
      sourceOrigin: args.smokeSourceOrigin,
      targetOrigin: args.smokeTargetOrigin,
    });
    output.verify = verified;
    if (!verified.ok) ok = false;
  }

  if (args.smoke && !args.smokeTargetOrigin) {
    if (!targetUrl) throw new Error("--smoke requires --target-url <url>");
    const targetSrv = await startStokeServer({ dbUrl: targetUrl, demo: true });
    let sourceSrv: Awaited<ReturnType<typeof startStokeServer>> | undefined;
    try {
      if (sourceUrl && args.verify) {
        sourceSrv = await startStokeServer({ dbUrl: sourceUrl, demo: true });
      }
      const smoke = await runLiveHttpSmoke({
        targetOrigin: targetSrv.origin,
        sourceOrigin: sourceSrv?.origin,
      });
      output.smoke = smoke;
      if (!smoke.ok) ok = false;
    } finally {
      await Promise.all([targetSrv.stop().catch(() => {}), sourceSrv?.stop().catch(() => {})]);
    }
  }

  output.ok = ok;
  output.elapsedMs = Math.round(performance.now() - start);
  console.log(JSON.stringify(output, null, 2));
  return ok ? 0 : 2;
}

if (import.meta.main) {
  try {
    process.exitCode = await main();
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}
