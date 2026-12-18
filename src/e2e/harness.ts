// Shared ephemeral PostgreSQL 16 + live zero-loopback server.ts + Playwright harness
// for Stoke's deep E2E suites (RLS Matrix, Chaos Co-Edit, Perf Budget, Ballot/OAuth/Whova).
import { SQL } from "bun";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { join } from "node:path";
import { installEvents } from "../engine/events";
import { initialize } from "../engine/store";

export const ROOT_DIR = join(import.meta.dir, "../..");

const activeContainers = new Set<string>();
const activeProcs = new Set<Bun.Subprocess>();
let exitHookRegistered = false;

function registerSafetyCleanup() {
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  const cleanupSync = () => {
    for (const p of activeProcs) {
      try {
        p.kill("SIGKILL");
      } catch {}
    }
    activeProcs.clear();
    for (const id of activeContainers) {
      try {
        Bun.spawnSync(["docker", "rm", "-fv", id], { stdout: "ignore", stderr: "ignore" });
      } catch {}
    }
    activeContainers.clear();
  };
  process.on("exit", cleanupSync);
  process.on("SIGINT", () => {
    cleanupSync();
    process.exit(130);
  });
  process.on("SIGTERM", () => {
    cleanupSync();
    process.exit(143);
  });
}

export async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const addr = s.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      s.close((err) => (err ? reject(err) : resolve(port)));
    });
    s.on("error", reject);
  });
}

export function findChromium(): string {
  if (process.env.CHROMIUM && existsSync(process.env.CHROMIUM)) return process.env.CHROMIUM;
  for (const p of ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome"]) {
    if (existsSync(p)) return p;
  }
  throw new Error("Chromium binary not found; set CHROMIUM=/path/to/chromium");
}

export async function launchBrowser(): Promise<any> {
  const req = createRequire(import.meta.url);
  const { chromium } = req("playwright-core");
  return chromium.launch({
    executablePath: findChromium(),
    headless: true,
    args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage"],
  });
}

export interface EphemeralPg {
  containerId: string;
  port: number;
  dsn: string;
  stop: () => Promise<void>;
}

/**
 * Boot a disposable PostgreSQL 16 Docker container on `127.0.0.1:<port>`,
 * create `engine_reader` role, and guarantee `docker rm -fv` cleanup in `stop()` and on exit.
 */
export async function startEphemeralPg(
  preferredPort: number,
  label = "stoke-e2e",
  opts: { memory?: string; sharedBuffers?: string } = {},
): Promise<EphemeralPg> {
  registerSafetyCleanup();
  const password = randomBytes(20).toString("hex");
  const containerName = `${label}-${preferredPort}-${randomBytes(4).toString("hex")}`;
  const memory = opts.memory ?? "1280m";
  const sharedBuffers = opts.sharedBuffers ?? (memory === "512m" ? "128MB" : "256MB");

  // Try preferred port first; fall back to ephemeral Docker port if preferred port is occupied.
  let run = Bun.spawnSync(
    [
      "docker",
      "run",
      "-d",
      "--name",
      containerName,
      `--memory=${memory}`,
      "-p",
      `127.0.0.1:${preferredPort}:5432`,
      "-e",
      `POSTGRES_PASSWORD=${password}`,
      "postgres:16-alpine",
      "-c",
      `shared_buffers=${sharedBuffers}`,
      "-c",
      "max_connections=100",
    ],
    { stdout: "pipe", stderr: "pipe" },
  );

  if (run.exitCode !== 0) {
    // Clean up failed container name if created, then retry with dynamic port.
    Bun.spawnSync(["docker", "rm", "-fv", containerName], { stdout: "ignore", stderr: "ignore" });
    run = Bun.spawnSync(
      [
        "docker",
        "run",
        "-d",
        "--name",
        containerName,
        `--memory=${memory}`,
        "-p",
        "127.0.0.1::5432",
        "-e",
        `POSTGRES_PASSWORD=${password}`,
        "postgres:16-alpine",
        "-c",
        `shared_buffers=${sharedBuffers}`,
        "-c",
        "max_connections=100",
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    if (run.exitCode !== 0) {
      throw new Error(`Failed to start ephemeral PG16 container: ${run.stderr.toString()}`);
    }
  }

  const containerId = run.stdout.toString().trim();
  activeContainers.add(containerId);

  const stop = async () => {
    if (!activeContainers.has(containerId)) return;
    activeContainers.delete(containerId);
    const p = Bun.spawn(["docker", "rm", "-fv", containerId], { stdout: "ignore", stderr: "ignore" });
    await p.exited;
  };

  try {
    let ready = false;
    for (let i = 0; i < 80; i++) {
      const check = Bun.spawnSync(["docker", "exec", containerId, "pg_isready", "-h", "127.0.0.1", "-U", "postgres"], {
        stdout: "ignore",
        stderr: "ignore",
      });
      if (check.exitCode === 0) {
        ready = true;
        break;
      }
      await Bun.sleep(250);
    }
    if (!ready) throw new Error(`PG16 container ${containerId} did not become ready`);

    const role = Bun.spawnSync(
      ["docker", "exec", containerId, "psql", "-U", "postgres", "-c", "create role engine_reader nologin"],
      { stdout: "pipe", stderr: "pipe" },
    );
    if (role.exitCode !== 0) {
      throw new Error(`Failed to create engine_reader role: ${role.stderr.toString()}`);
    }

    const portOut = Bun.spawnSync(["docker", "port", containerId, "5432/tcp"], { stdout: "pipe", stderr: "pipe" });
    const hostPort = portOut.stdout.toString().trim().split("\n")[0].trim();
    const actualPort = Number(hostPort.split(":").pop());
    const dsn = `postgres://postgres:${password}@${hostPort}/postgres`;

    return { containerId, port: actualPort, dsn, stop };
  } catch (e) {
    await stop();
    throw e;
  }
}

export interface FreshDb {
  adminDb: SQL;
  db: SQL;
  dbName: string;
  dbUrl: string;
  close: () => Promise<void>;
}

export async function createFreshDb(adminDsn: string, prefix = "e2e"): Promise<FreshDb> {
  const parsed = new URL(adminDsn);
  const dbName = `${prefix}_${randomBytes(8).toString("hex")}`;
  const adminDb = new SQL(parsed.href, { max: 2 });
  await adminDb.unsafe(`create database ${dbName}`);
  parsed.pathname = "/" + dbName;
  const dbUrl = parsed.href;
  const db = new SQL(dbUrl, { max: 10 });
  await initialize(db);
  await installEvents(db);
  return {
    adminDb,
    db,
    dbName,
    dbUrl,
    close: async () => {
      await db.close().catch(() => {});
      await adminDb.close().catch(() => {});
    },
  };
}

export interface StartServerOpts {
  dbUrl: string;
  port?: number;
  nodeEnv?: "production" | "development";
  demo?: boolean;
  sessionSecret?: string;
  env?: Record<string, string | undefined>;
  preload?: string;
  timeoutMs?: number;
}

export interface RunningServer {
  port: number;
  origin: string;
  proc: Bun.Subprocess;
  stderr: string[];
  stdout: string[];
  stop: (signal?: NodeJS.Signals) => Promise<void>;
}

export async function waitForServer(origin: string, timeoutMs = 45_000, proc?: Bun.Subprocess): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (proc && proc.exitCode !== null) {
      throw new Error(`Stoke server exited prematurely with code ${proc.exitCode}`);
    }
    try {
      const r = await fetch(origin + "/auth/me");
      if (r.ok) return;
    } catch {}
    await Bun.sleep(150);
  }
  throw new Error(`Stoke server at ${origin} did not become ready within ${timeoutMs}ms`);
}

export async function startStokeServer(opts: StartServerOpts): Promise<RunningServer> {
  registerSafetyCleanup();
  const port = opts.port ?? (await freePort());
  const origin = `http://127.0.0.1:${port}`;
  const args = ["bun"];
  if (opts.preload) args.push("--preload", opts.preload);
  args.push("--no-env-file", "server.ts");

  const env: Record<string, string | undefined> = {
    ...process.env,
    PORT: String(port),
    PUBLIC_URL: origin,
    NODE_ENV: opts.nodeEnv ?? "production",
    STOKE_DEMO: opts.demo === false ? "0" : "1",
    STOKE_DEMO_BIND: "127.0.0.1",
    STOKE_ENGINE_DSN: opts.dbUrl,
    STOKE_ENGINE_MIXED: "1",
    STOKE_ENGINE_TRACKER_INTAKE: "1",
    STOKE_BINARY_SWEEP: "off",
    SESSION_SECRET: opts.sessionSecret ?? "e2e-deep-suite-secret-0123456789abcdef",
    ...(opts.env ?? {}),
  };
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete env[k];
  }

  const proc = Bun.spawn(args, {
    cwd: ROOT_DIR,
    env: env as Record<string, string>,
    stdout: "pipe",
    stderr: "pipe",
  });
  activeProcs.add(proc);

  const stderr: string[] = [];
  const stdout: string[] = [];
  const pump = async (stream: ReadableStream<Uint8Array> | null, out: string[]) => {
    if (!stream) return;
    const reader = stream.getReader();
    const dec = new TextDecoder();
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value) {
          out.push(dec.decode(value, { stream: true }));
          if (out.length > 200) out.shift();
        }
      }
    } catch {}
  };
  void pump(proc.stderr as ReadableStream<Uint8Array>, stderr);
  void pump(proc.stdout as ReadableStream<Uint8Array>, stdout);

  const stop = async (signal: NodeJS.Signals = "SIGTERM") => {
    if (!activeProcs.has(proc)) return;
    activeProcs.delete(proc);
    try {
      proc.kill(signal);
    } catch {}
    await Promise.race([proc.exited, Bun.sleep(5_000)]);
    if (proc.exitCode === null) {
      try {
        proc.kill("SIGKILL");
      } catch {}
      await proc.exited;
    }
  };

  try {
    await waitForServer(origin, opts.timeoutMs ?? 45_000, proc);
    return { port, origin, proc, stderr, stdout, stop };
  } catch (e) {
    await stop("SIGKILL");
    throw new Error(`${(e as Error).message}\n--- stdout ---\n${stdout.join("")}\n--- stderr ---\n${stderr.join("")}`);
  }
}

export interface ApiOptions {
  method?: string;
  actor?: string;
  bearer?: string;
  cookie?: string;
  body?: any;
  headers?: Record<string, string>;
}

export function makeApi(origin: string) {
  return async function api(path: string, opts: ApiOptions = {}): Promise<Response> {
    const headers: Record<string, string> = {
      accept: "application/fhir+json, application/json",
      ...(opts.actor ? { "x-stoke-acting-as": opts.actor } : {}),
      ...(opts.bearer ? { authorization: `Bearer ${opts.bearer}` } : {}),
      ...(opts.cookie ? { cookie: opts.cookie } : {}),
      ...(opts.body !== undefined ? { "content-type": "application/fhir+json" } : {}),
      ...(opts.headers ?? {}),
    };
    return fetch(origin + path, {
      method: opts.method ?? (opts.body !== undefined ? "POST" : "GET"),
      headers,
      body: opts.body === undefined ? undefined : typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body),
      redirect: "manual",
    });
  };
}
