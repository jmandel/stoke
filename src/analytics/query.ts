// Every query, including named reports, runs in a disposable Linux namespace.
// No shell, production credentials, network, source database or writable mounts.
export class AnalyticsError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}
let active = 0;
export function selectOnly(input: unknown, limit: number) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000)
    throw new AnalyticsError("Choose between 1 and 1,000 rows.");
  if (typeof input !== "string" || input.length > 12000)
    throw new AnalyticsError("Provide a SELECT query up to 12,000 characters.");
  const sql = input.trim().replace(/;$/, "");
  if (!/^(select|with)\b/i.test(sql) || /[;\0]/.test(sql))
    throw new AnalyticsError("Run one SELECT or WITH query at a time.");
  return "SELECT * FROM (\n" + sql + "\n) AS result LIMIT " + limit;
}
export async function query(file: string, input: unknown, limit = 100, format = "json") {
  const sql = selectOnly(input, limit);
  const binary = Bun.which("duckdb");
  if (!binary) throw new AnalyticsError("DuckDB is unavailable.", 503);
  if (active >= 3) throw new AnalyticsError("The analytics workers are busy. Try again shortly.", 429);
  active++;
  try {
    const p = Bun.spawn(
      [
        "prlimit",
        "--as=800000000",
        "--cpu=5",
        "--nofile=64",
        "--core=0",
        "--",
        "bwrap",
        "--unshare-all",
        "--die-with-parent",
        "--new-session",
        "--clearenv",
        "--ro-bind",
        "/usr/lib",
        "/usr/lib",
        "--ro-bind",
        "/usr/lib64",
        "/usr/lib64",
        "--symlink",
        "usr/lib",
        "/lib",
        "--symlink",
        "usr/lib64",
        "/lib64",
        "--ro-bind",
        binary,
        "/duckdb",
        "--ro-bind",
        file,
        "/tables.db",
        "--dev",
        "/dev",
        "--",
        "/duckdb",
        "-readonly",
        "-no-init",
        "-batch",
        "-bail",
        format === "csv" ? "-csv" : "-json",
        "/tables.db",
        "-cmd",
        "SET threads=1; SET memory_limit='96MB';",
        "-cmd",
        ".safe_mode",
        "-c",
        sql,
      ],
      { env: { PATH: "/usr/bin:/bin" }, stdin: "ignore", stdout: "pipe", stderr: "pipe" }
    );
    const timer = setTimeout(() => p.kill(9), 6500);
    async function read(pipe: ReadableStream<Uint8Array>) {
      let size = 0;
      const chunks = [];
      for await (const c of pipe) {
        if ((size += c.length) > 4_000_000) {
          p.kill(9);
          throw new AnalyticsError("Result too large. Select fewer columns or rows.");
        }
        chunks.push(c);
      }
      return Buffer.concat(chunks).toString();
    }
    try {
      const [out, err, code] = await Promise.all([read(p.stdout), read(p.stderr), p.exited]);
      if (code !== 0 || err.trim()) {
        const message = /^(?:Parser|Binder|Catalog|Conversion|Invalid Input|Out of Memory|Permission) Error:/.test(err)
          ? err.split("\n")[0].slice(0, 400)
          : "Query failed or exceeded the worker limits.";
        throw new AnalyticsError(message);
      }
      if (format === "csv") return out;
      const rows = JSON.parse(out.trim() || "[]");
      return format === "ndjson" ? rows.map((r: any) => JSON.stringify(r) + "\n").join("") : JSON.stringify(rows);
    } finally {
      clearTimeout(timer);
    }
  } finally {
    active--;
  }
}
