import { hasUnits } from "./responsibility";
import { dashboards, defaultGroup, reportSQL, standalone, tables, visual, type Dashboard } from "./workgroupSql";
import { chartExamples } from "./presets";
import { reportLibrary, savedSql } from "./library";
import { selectOnly } from "./query";
import { AnalyticsError, query } from "./query";
import { jsonNestingExceeds } from "../server/csrf";
import { resolve } from "node:path";

export const analyticsRoot = process.env.STOKE_ANALYTICS_DIR && resolve(process.env.STOKE_ANALYTICS_DIR);
// Only predeclared, public previews can share a worker and result. The
// generation is immutable, and is checked for expiry before this cache.
const previews = new Map<string, Promise<string>>();
const generation = /^\d{13}-[0-9a-f]{8}$/;
const mime = "application/fhir+json";
type Subject = { name: string; canonical: string; definition: string; parquet: string };
type Catalog = { snapshot: string; generation: string; views: Subject[]; reports: Subject[] };
function invalid(text: string, status = 400): never {
  throw new AnalyticsError(text, status);
}
export function describeAnalytics(rest: any) {
  rest.operation ??= [];
  for (const name of ["SQLRun", "SQLExport"]) {
    rest.operation.push({
      name: name === "SQLRun" ? "sql-run" : "sql-export",
      definition: "http://hl7.org/fhir/uv/sql-on-fhir/OperationDefinition/" + name,
      documentation:
        "Stoke public snapshot subset. Named subjects only. Run JSON, NDJSON or CSV up to 1,000 rows. Export Parquet. See /llms-full.txt?section=analytics.",
    });
  }
}
async function body(req: Request) {
  if (!req.headers.get("content-type")?.split(";")[0].endsWith("json")) invalid("Use a JSON request.", 415);
  let text = "";
  if (req.body)
    for await (const b of req.body.pipeThrough(new TextDecoderStream())) {
      text += b;
      if (text.length > 32000) invalid("Request too large.", 413);
    }
  if (jsonNestingExceeds(text)) invalid("JSON nesting limit exceeded.");
  try {
    return JSON.parse(text);
  } catch {
    invalid("Invalid JSON.");
  }
}
function parameters(data: any): any[] {
  if (data?.resourceType !== "Parameters" || !Array.isArray(data.parameter))
    invalid("Expected a FHIR Parameters resource.");
  return data.parameter;
}
function params(parts: any[], p = new URLSearchParams()) {
  for (const part of parts) {
    const value =
      part?.valueCanonical ??
      part?.valueReference?.reference ??
      part?.valueCode ??
      part?.valueString ??
      part?.valueInteger;
    if (!part?.name || value == null || p.has(part.name)) invalid("Expected one value per parameter.");
    p.set(part.name, String(value));
  }
  return p;
}
function allow(p: URLSearchParams, allowed: string[]) {
  for (const k of p.keys())
    if (!allowed.includes(k) || p.getAll(k).length !== 1) invalid("Unsupported or duplicate parameter: " + k);
}
function subject(p: URLSearchParams, items: Subject[]) {
  const names = ["subject", "subjectCanonical", "subjectReference"].filter((k) => p.has(k));
  if (names.length !== 1) invalid("Name exactly one subject.");
  const value = p.get(names[0]);
  return (
    items.find((x) => value === x.name || value === x.canonical || value === x.canonical.split("/fhir/")[1]) ??
    invalid("Unknown analytics subject.", 404)
  );
}
function currentCatalog(cat: Catalog) {
  if (cat.views.some((v) => v.name === "activity"))
    invalid("This snapshot contains retired demo activity. Rebuild analytics to use recorded events.", 410);
  return cat;
}
export async function publication(input: any, root = analyticsRoot) {
  if (!root) invalid("No analytics snapshot configured.", 503);
  const id = (await Bun.file(root + "/current").text()).trim();
  if (!generation.test(id)) invalid("Snapshot unavailable.", 503);
  const cat = currentCatalog(await Bun.file(root + "/" + id + "/catalog.json").json());
  const sql = savedSql(input);
  if (!sql || typeof input.title !== "string" || !input.title.trim() || input.title.length > 140)
    invalid("Provide a SQLQuery Library with a title and one SQL attachment.");
  selectOnly(sql, 100);
  const token = crypto.randomUUID().replaceAll("-", "");
  return {
    ...reportLibrary(input.title.trim(), sql, [...cat.views, ...cat.reports]),
    url: "urn:uuid:" + crypto.randomUUID(),
    name: "Report_" + token,
  };
}
export interface AnalyticsRequestOptions {
  clientIp?: string;
  authenticated?: boolean | (() => Promise<boolean>);
  principal?: string | (() => Promise<string | undefined>);
}

export async function analytics(
  req: Request,
  origin: string,
  root = analyticsRoot,
  read?: (path: string) => Promise<any>,
  opts?: AnalyticsRequestOptions,
): Promise<Response> {
  const url = new URL(req.url),
    path = url.pathname,
    p = url.searchParams;
  const custom = path === "/analytics/query";
  const post = req.method === "POST";
  try {
    if (!root) invalid("Analytics is not configured on this server.", 503);
    const run = path === "/fhir/$sql-run",
      exp = path === "/fhir/$sql-export";
    if (custom ? !post : !(req.method === "GET" || req.method === "HEAD" || (post && (run || exp))))
      invalid("Method unavailable.", 405);
    const file = /^\/analytics\/files\/([\w-]+)\/([a-z][a-z0-9_]*\.(?:parquet|json))$/.exec(path);
    const job = /^\/analytics\/(status|manifest)\/([\w-]+)$/.exec(path);
    if (path === "/analytics/guide")
      return new Response(
        (await Bun.file(import.meta.dir + "/../../docs/analytics.md").text()) +
          "\n" +
          (await Bun.file(import.meta.dir + "/../../docs/analytics-history.md").text()),
        { headers: { "content-type": "text/plain;charset=utf-8" } }
      );
    const pinned =
      run || custom || path === "/analytics/catalog.json" || path === "/analytics/charts.json"
        ? p.get("generation")
        : null;
    if (pinned) p.delete("generation");
    const id = file?.[1] ?? job?.[2] ?? pinned ?? (await Bun.file(root + "/current").text()).trim();
    if (!generation.test(id)) invalid("Unknown snapshot.", 404);
    const base = root + "/" + id;
    const catalogFile = Bun.file(base + "/catalog.json");
    if (!(await catalogFile.exists())) invalid("Snapshot expired. Refresh the catalog.", 410);
    const cat = currentCatalog(await catalogFile.json());
    const items = [...cat.views, ...cat.reports];
    const headers = new Headers({
      "cache-control": "no-store",
      "x-stoke-snapshot": cat.snapshot,
      "x-content-type-options": "nosniff",
    });
    if (path === "/analytics/charts.json") {
      const community = hasUnits(cat.views);
      const examples = chartExamples(cat.snapshot, community).flatMap(({ name, title, help, sql, spec, path, inputs }) => {
        const source = items.find((x) => x.name === name);
        return source
          ? [
              {
                title,
                help,
                path,
                table: name,
                parquet: source.parquet,
                definition: source.definition,
                sql,
                inputs: items
                  .filter((x) => inputs.includes(x.name))
                  .map(({ name, parquet }) => ({ name, parquet })),
                spec: {
                  ...spec,
                  usermeta: { stoke: { ...(spec as any).usermeta?.stoke, table: name, inputs, sql } },
                },
              },
            ]
          : [];
      });
      const needed = tables(community);
      const inputs = items.filter((x) => needed.includes(x.name)).map(({ name, parquet }) => ({ name, parquet }));
      const workgroups =
        inputs.length === needed.length
          ? (Object.keys(dashboards) as Dashboard[]).map((mode) => {
              const sql = standalone(reportSQL(mode, cat.snapshot, defaultGroup, ""), community);
              const table = "wg_" + mode;
              return {
                title: dashboards[mode],
                help: "Default workgroup: " + defaultGroup,
                path: "/analytics#dashboard=" + mode,
                table,
                sql,
                inputs,
                spec: { ...visual(mode, cat.snapshot), usermeta: { stoke: { table, inputs: needed, sql } } },
              };
            })
          : [];
      return Response.json(
        { generation: id, snapshot: cat.snapshot, examples: [...examples, ...workgroups] },
        { headers }
      );
    }
    if (path === "/analytics/catalog.json") return Response.json(cat, { headers });
    if (file || /^\/fhir\/(Library|ViewDefinition)\/analytics-/.test(path)) {
      const item = items.find((x) =>
        file ? [x.definition, x.parquet].includes(path) : x.canonical.endsWith(path)
      );
      if (!item) invalid("Unknown artifact.", 404);
      const parquet = path === item.parquet;
      const name = item.name + (parquet ? ".parquet" : ".json");
      headers.set("content-type", parquet ? "application/vnd.apache.parquet" : mime);
      const bodyFile = Bun.file(base + "/" + name);
      if (parquet) {
        // Only generation-specific, immutable public files may be reused.
        // Revalidate on every read so retired snapshots still disappear.
        if (!(await bodyFile.exists())) invalid("Snapshot file expired.", 410);
        const etag = '"' + id + "/" + name + '"';
        headers.set("content-disposition", 'attachment; filename="' + name + '"');
        headers.set("cache-control", "private, no-cache, must-revalidate");
        headers.set("etag", etag);
        if (req.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers });
      }
      return new Response(bodyFile, { headers });
    }
    if (exp || job) {
      let picks: { name: string; key: string }[] = [];
      if (job) {
        allow(p, ["outputs"]);
        picks = (p.get("outputs") || "").split(",").map((pair) => {
          const [name, key] = pair.split(":");
          return { name, key };
        });
      } else {
        if (post) {
          const parts = parameters(await body(req));
          params(
            parts.filter((x) => x.name !== "subject"),
            p
          );
          for (const part of parts.filter((x) => x.name === "subject")) {
            if (!Array.isArray(part.part)) invalid("Provide subject parts with subjectCanonical.");
            const q = params(part.part);
            allow(q, ["name", "subjectCanonical", "subjectReference"]);
            const item = subject(q, items);
            picks.push({ name: q.get("name") ?? item.name, key: item.name });
          }
        }
        for (const [k, v] of p) {
          if (k === "_format") continue;
          if (!["subject", "subjectCanonical", "subjectReference"].includes(k))
            invalid("Unsupported export parameter: " + k);
          const item = subject(new URLSearchParams({ [k]: v }), items);
          picks.push({ name: item.name, key: item.name });
        }
        if (p.getAll("_format").length > 1 || (p.has("_format") && p.get("_format") !== "parquet"))
          invalid("This server exports Parquet snapshots.");
      }
      if (
        !picks.length ||
        picks.length > 64 ||
        new Set(picks.map((x) => x.name)).size !== picks.length ||
        picks.some((x) => !/^[\w.-]{1,64}$/.test(x.name) || !items.some((v) => v.name === x.key))
      )
        invalid("Choose distinct, known export subjects.");
      const args = "?outputs=" + encodeURIComponent(picks.map((x) => x.name + ":" + x.key).join(","));
      if (!job) {
        headers.set("content-location", origin + "/analytics/status/" + id + args);
        return new Response(null, { status: 202, headers });
      }
      if (job[1] === "status") return Response.redirect(origin + "/analytics/manifest/" + id + args, 303);
      headers.set("content-type", mime);
      return Response.json(
        {
          resourceType: "Parameters",
          parameter: [
            { name: "exportId", valueString: id },
            { name: "_format", valueCode: "parquet" },
            ...picks.map((x) => ({
              name: "output",
              part: [
                { name: "name", valueString: x.name },
                { name: "location", valueUri: origin + items.find((v) => v.name === x.key)!.parquet },
              ],
            })),
          ],
        },
        { headers }
      );
    }
    if (!run && !custom) invalid("Unknown analytics endpoint.", 404);
    let known = false;
    let sql: string,
      limit: number,
      format = "json";
    if (custom) {
      const data = await body(req);
      sql = data?.sql;
      limit = data?.limit ?? 100;
    } else {
      if (post) params(parameters(await body(req)), p);
      allow(p, ["subject", "subjectCanonical", "subjectReference", "_limit", "_format"]);
      const saved = p.get("subjectReference")?.match(/^Library\/([a-zA-Z0-9.-]{1,64})$/);
      let name: string;
      if (saved && !saved[1].startsWith("analytics-") && read) {
        if (p.has("subject") || p.has("subjectCanonical")) invalid("Name exactly one subject.");
        sql = savedSql(await read(saved[0])) ?? invalid("Unknown saved report.", 404);
        name = "report";
      } else {
        const item = subject(p, items);
        sql = 'SELECT * FROM "' + item.name + '"';
        known = true;
        name = item.name;
      }
      limit = Number(p.get("_limit") ?? 100);
      const accept = req.headers.get("accept")?.split(",")[0].split(";")[0];
      format =
        p.get("_format") ??
        (accept === "text/csv" ? "csv" : accept === "application/x-ndjson" ? "ndjson" : "json");
      if (!["json", "ndjson", "csv"].includes(format))
        invalid("Run supports JSON, CSV and NDJSON. Use $sql-export for full Parquet.");
      if (format === "csv") headers.set("content-disposition", 'attachment; filename="' + name + '.csv"');
    }
    headers.set(
      "content-type",
      format === "csv"
        ? "text/csv; charset=utf-8"
        : format === "ndjson"
          ? "application/x-ndjson"
          : "application/json"
    );
    const runQuery = async () => {
      const principal =
        typeof opts?.principal === "function" ? await opts.principal() : opts?.principal;
      const authenticated =
        principal
          ? true
          : typeof opts?.authenticated === "function"
            ? await opts.authenticated()
            : Boolean(opts?.authenticated);
      return query(base + "/tables.db", sql, limit, format, {
        authenticated,
        clientIp: opts?.clientIp,
        principal,
      });
    };
    if (!known || limit !== 100 || format !== "json") return new Response(await runQuery(), { headers });
    const key = base + ":" + sql;
    let result = previews.get(key);
    if (!result) {
      result = runQuery();
      if (previews.size >= 48) previews.delete(previews.keys().next().value!);
      previews.set(key, result);
      const evict = () => {
        if (previews.get(key) === result) previews.delete(key);
      };
      result.then((text) => {
        if (text.length > 250000) evict();
      }, evict);
    }
    return new Response(await result, { headers });
  } catch (e) {
    const err =
      e instanceof AnalyticsError ? e : new AnalyticsError("The analytics snapshot is unavailable.", 503);
    const { message, status } = err;
    const errHeaders: Record<string, string> = { "content-type": custom ? "application/json" : mime };
    if (err.retryAfter !== undefined) errHeaders["retry-after"] = String(err.retryAfter);
    return Response.json(
      custom
        ? { error: message }
        : {
            resourceType: "OperationOutcome",
            issue: [{ severity: "error", code: status === 503 ? "transient" : "invalid", diagnostics: message }],
          },
      { status, headers: errHeaders }
    );
  }
}
