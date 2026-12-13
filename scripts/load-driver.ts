// Anonymous read journeys captured against the current React app. Use only on the test relay or rehearsal.
import { hostname } from "node:os";
import { readFileSync } from "node:fs";

type Resource = Record<string, any>;
type Check = (result: Resource) => boolean;
type Sample = { name: string; ms: number; bytes: number; error?: string; appMs?: number };
type Cpu = { total: number; idle: number; steal: number };
const system = "https://stoke.exe.xyz/fhir"; // Identifier namespace only. No requests are made to this address.
const memberKey = encodeURIComponent(system + "/sid/project-key|");
const kinds = encodeURIComponent(
  ["tracker", "workflow", "field-set"].map((x) => system + "/CodeSystem/kind|" + x).join(","),
);
const triaged =
  "Task?tracker=Basic/tracker-fhir&business-status=" +
  system +
  "/CodeSystem/workflow-state|triaged&_sort=-modified,_id&_count=50&_offset=0&_total=accurate";
const queries = {
  spaces: "Group?identifier=" + memberKey + "&_count=200",
  trackers: "Basic?code=" + kinds + "&_count=500",
  people: "Practitioner/$directory",
  triaged,
};
const fhirKey = (r: Resource) => r.identifier?.find((i: Resource) => /^FHIR-\d+$/.test(i.value))?.value;
const bundle = (r: Resource) =>
  r.resourceType === "Bundle" && r.type === "searchset" && (!r.entry || Array.isArray(r.entry));
const rows = (r: Resource): Resource[] => r.entry?.map((e: Resource) => e.resource) ?? [];
const search =
  (type: string, required = false): Check =>
  (r) =>
    bundle(r) && (!required || rows(r).length > 0) && rows(r).every((x) => x?.resourceType === type);
const byType =
  (type: string): Check =>
  (r) =>
    Array.isArray(r) && r.length > 0 && r.every((x) => typeof x.id === "string" && typeof x[type] === "string");
const triageCheck: Check = (r) =>
  search("Task", true)(r) &&
  r.total >= rows(r).length &&
  rows(r).every((x) => fhirKey(x) && x.businessStatus?.coding?.some((c: Resource) => c.code === "triaged"));
export const states = [
  "triaged",
  "submitted",
  "waiting-for-input",
  "resolved-change-required",
  "resolved-no-change",
  "applied",
  "published",
  "deferred",
  "duplicate",
];
const terms =
  "minutes 2026 resource patient encounter observation medication search profile extensions operation definition value coding terminology questionnaire implementation guide version publication ballot normative agenda work group document plan project request connectathon track example status update mapping code reference bundle review report resolution proposal elements cardinality family history workflow data validation test".split(
    " ",
  );
export function filterPage(i: number, sizes: number[]) {
  const stateIndex = i % sizes.length;
  const round = Math.floor(i / sizes.length);
  const order = round % 2 ? "modified,_id" : "-modified,_id";
  const offset = 50 * (Math.floor(round / 2) % Math.min(8, Math.ceil(sizes[stateIndex] / 50)));
  return { stateIndex, order, offset };
}
export function validPage(b: Resource, state: string, offset: number, total: number, order: string) {
  if (!search("Task", true)(b) || b.total !== total || rows(b).length !== Math.min(50, total - offset)) return false;
  const tasks = rows(b);
  if (new Set(tasks.map((t) => t.id)).size !== tasks.length) return false;
  return tasks.every((t, i) => {
    const time = Date.parse(t.lastModified);
    if (
      !t.id ||
      !Number.isFinite(time) ||
      !fhirKey(t) ||
      !t.businessStatus?.coding?.some((c: Resource) => c.code === state)
    )
      return false;
    if (!i) return true;
    const previous = Date.parse(tasks[i - 1].lastModified);
    return order.startsWith("-") ? time <= previous : time >= previous;
  });
}
const out = (o: Resource) => console.log(JSON.stringify({ at: new Date().toISOString(), ...o }));

function cpu(): Cpu {
  const fields = readFileSync("/proc/stat", "utf8").split("\n")[0].split(/\s+/).slice(1, 9).map(Number);
  return { total: fields.reduce((a, b) => a + b, 0), idle: fields[3] + fields[4], steal: fields[7] };
}
function diff(a: Cpu, b: Cpu) {
  const d = b.total - a.total;
  if (d <= 0) return {};
  const steal = (b.steal - a.steal) / d;
  return {
    generatorBusyPct: Math.round(1000 * (1 - steal - (b.idle - a.idle) / d)) / 10,
    generatorStealPct: Math.round(1000 * steal) / 10,
  };
}
// The proxy emits app;dur separately from accumulated HAPI time and cache disposition.
export function appDuration(header: string | null) {
  const match = /(?:^|,)\s*app\s*;\s*dur\s*=\s*(\d+(?:\.\d+)?)\s*(?=;|,|$)/i.exec(header ?? "");
  return match && Number.isFinite(Number(match[1])) ? Number(match[1]) : undefined;
}

export function summary(samples: Sample[]) {
  const ms = samples
    .filter((x) => !x.error)
    .map((x) => x.ms)
    .sort((a, b) => a - b);
  const q = (n: number) => (ms.length ? Math.round(ms[Math.ceil(n * ms.length) - 1]) : null);
  const app = samples
    .filter((x) => !x.error && x.appMs !== undefined)
    .map((x) => x.appMs!)
    .sort((a, b) => a - b);
  const appQ = (n: number) => app[Math.ceil(n * app.length) - 1];
  const errors: Record<string, number> = {};
  for (const s of samples) if (s.error) errors[s.error] = (errors[s.error] ?? 0) + 1;
  return {
    ...(app.length
      ? { appMs: { count: app.length, p50: appQ(0.5), p95: appQ(0.95), p99: appQ(0.99), max: appQ(1) } }
      : {}),
    count: samples.length,
    failed: samples.length - ms.length,
    errors,
    bytes: samples.reduce((a, b) => a + b.bytes, 0),
    p50: q(0.5),
    p95: q(0.95),
    p99: q(0.99),
    max: q(1),
  };
}
function byName(samples: Sample[]) {
  return Object.fromEntries(
    [...new Set(samples.map((s) => s.name))]
      .sort()
      .map((name) => [name, summary(samples.filter((s) => s.name === name))]),
  );
}
class Miss extends Error {}
export function endpoint(mode: string, host: string) {
  if (host === "stoke-load" && mode === "mixed-reads") return "http://127.0.0.1:8799/fhir/";
  if (mode === "rehearsal" || mode === "broad-rehearsal") return "http://127.0.0.1:18879/fhir/";
  if (host === "stoke-loadgen" && ["probe", "smoke", "ramp", "scale", "broad", "quarter", "mixed-reads"].includes(mode))
    return "http://127.0.0.1:18799/fhir/";
  throw Error("Use rehearsal locally. Remote profiles require stoke-loadgen and its test relay.");
}
async function main() {
  const [mode, ...extra] = process.argv.slice(2);
  if (extra.length) throw Error("Expected exactly one profile");
  const origin = endpoint(mode, hostname());
  const broad = mode === "mixed-reads" || mode === "quarter" || mode === "broad" || mode === "broad-rehearsal";
  const req: Sample[] = [],
    visits: Sample[] = [];
  async function get(name: string, path: string, check: Check): Promise<Resource> {
    const url = new URL(path, origin);
    if (!url.href.startsWith(origin)) throw Error("Not a test URL");
    let appMs: number | undefined,
      bytes = 0,
      error: string | undefined;
    const t = performance.now();
    const signal = AbortSignal.timeout(12_000);
    try {
      const r = await fetch(url, { redirect: "error", signal, headers: { accept: "application/fhir+json" } });
      appMs = appDuration(r.headers.get("server-timing"));
      const body = await r.arrayBuffer();
      bytes = body.byteLength;
      if (r.status !== 200) throw new Miss("http-" + r.status);
      const data = JSON.parse(new TextDecoder().decode(body));
      if (!data || !check(data)) throw new Miss("validation");
      return data;
    } catch (e) {
      error = signal.aborted
        ? "timeout"
        : e instanceof Miss
          ? e.message
          : e instanceof SyntaxError
            ? "invalid-json"
            : "transport";
      throw new Miss(error);
    } finally {
      req.push({ name, ms: performance.now() - t, bytes, error, appMs });
    }
  }
  async function parallel(...steps: Promise<unknown>[]) {
    const results = await Promise.allSettled(steps);
    for (const x of results) if (x.status === "rejected") throw x.reason;
  }
  const start = performance.now();
  const spaces = await get("spaces", queries.spaces, search("Group", true));
  const ids = rows(spaces).map((r) => r.id);
  const targetSpaces = ["cf-fhiri", "cf-fmg", "cf-fhir"].filter((id) => ids.includes(id));
  const trackers = await get("trackers", queries.trackers, search("Basic", true));
  if (!rows(trackers).some((r) => r.id === "tracker-fhir") || !targetSpaces.length) throw new Miss("seed-missing");
  const tasks = await get("triage", triaged, triageCheck);
  const keys = rows(tasks).map(fhirKey);
  const sizes: number[] = [];
  if (broad) {
    keys.length = 0;
    for (const state of states) {
      const matches = await get(
        "discover",
        triaged.replace("|triaged", "|" + state).replace("_count=50", "_count=200") +
          "&_elements=identifier,businessStatus,lastModified",
        (r) =>
          search("Task", true)(r) &&
          r.total >= rows(r).length &&
          rows(r).every((t) => fhirKey(t) && t.businessStatus?.coding?.some((c: Resource) => c.code === state)),
      );
      sizes.push(matches.total);
      keys.push(...rows(matches).map(fhirKey));
    }
    if (new Set(keys).size !== keys.length) throw new Miss("overlapping-states");
  }
  const pages: { space: string; id: string }[] = [];
  const outline = (id: string) => get("outline", "Group/" + id + "/$outline", byType("title"));
  for (const space of targetSpaces) {
    const list = (await outline(space)) as Resource[];
    const candidates = list
      .filter((x) => !x.template && /^cf-\d+$/.test(x.id))
      .sort((a, b) => (b.date ?? "").localeCompare(a.date ?? ""));
    for (const r of candidates.slice(0, broad ? undefined : 50)) pages.push({ space, id: r.id });
  }
  if (!pages.length) throw new Miss("pages-missing");
  out({
    phase: "probe",
    mode,
    elapsedMs: Math.round(performance.now() - start),
    spaces: targetSpaces.length,
    triaged: tasks.total,
    keys: keys.length,
    pages: pages.length,
    requests: byName(req),
  });
  if (mode === "probe") return;
  const related = (ref: string) =>
    parallel(
      get(
        "comments",
        "Communication?part-of=" + ref + "&_sort=-sent&_count=100",
        (r) => search("Communication")(r) && rows(r).every((x) => x.partOf?.some((p: Resource) => p.reference === ref)),
      ),
      get(
        "attachments",
        "DocumentReference?related=" + encodeURIComponent(ref) + "&status=current&_count=100",
        search("DocumentReference"),
      ),
    );
  const seen = new Map<string, Set<number>>();
  const jobs = {
    boot: () =>
      parallel(
        get("spaces", queries.spaces, search("Group", true)),
        get("trackers", queries.trackers, search("Basic", true)),
        get("directory", queries.people, byType("name")),
      ),
    tree: (i: number) => outline(targetSpaces[i % targetSpaces.length]),
    page: async (i: number) => {
      const p = pages[i % pages.length],
        ref = "Composition/" + p.id;
      await get(
        "page",
        ref,
        (r) =>
          r.resourceType === "Composition" && r.id === p.id && r.subject?.reference === "Group/" + p.space && !!r.title,
      );
      await related(ref);
    },
    issue: async (i: number) => {
      const key = keys[i % keys.length];
      const hit = await get(
        "issue",
        "Task?identifier=" + key + "&_count=2",
        (r) => search("Task", true)(r) && rows(r).length === 1 && fhirKey(rows(r)[0]) === key,
      );
      await related("Task/" + rows(hit)[0].id);
    },
    triage: (i: number) => {
      if (!broad) return get("triage", triaged, triageCheck);
      const { stateIndex, offset, order } = filterPage(i, sizes);
      const state = states[stateIndex];
      return get(
        "list",
        triaged
          .replace("|triaged", "|" + state)
          .replace("-modified,_id", order)
          .replace("_offset=0", "_offset=" + offset),
        (r) => validPage(r, state, offset, sizes[stateIndex], order),
      );
    },
    find: (i: number) => {
      const term = broad ? terms[i % terms.length] : ["minutes", "2026", "infrastructure", "2025", "FHIR"][i % 5];
      return parallel(
        get(
          "issueSuggestions",
          "Task?_elements=identifier,description,lastModified,owner,requester&_sort=-modified&summary:contains=" +
            term +
            "&_count=16",
          search("Task"),
        ),
        get(
          "pageSuggestions",
          "Composition?type=wiki-page&status=amended,final&category:not=archived&_elements=title,subject,date,author,attester&_sort=-date&title:contains=" +
            term +
            "&_count=24",
          (r) =>
            search("Composition", term === "minutes")(r) &&
            rows(r).every((x) => x.title?.toLowerCase().includes(term.toLowerCase())),
        ),
        get(
          "formSuggestions",
          "Questionnaire?status=active&title:contains=" + term + "&_elements=title,date&_count=8",
          search("Questionnaire"),
        ),
      );
    },
  };
  type Job = keyof typeof jobs;
  const mix: Job[] = [
    "boot",
    "triage",
    "issue",
    "page",
    "find",
    "tree",
    "issue",
    "page",
    "issue",
    "page",
    "triage",
    "find",
  ];
  const next = { boot: 0, tree: 0, page: 0, issue: 0, find: 0, triage: 0 };
  async function visit(name: Job, i: number) {
    const t = performance.now();
    let error: string | undefined;
    try {
      if (broad) {
        const stride = { page: 337, issue: 107, find: 17, triage: 1, tree: 1, boot: 1 }[name];
        const n = next[name]++ * stride;
        const lengths = {
          issue: keys.length,
          page: pages.length,
          tree: targetSpaces.length,
          find: terms.length,
          boot: 1,
        };
        const index = name === "triage" ? n : n % lengths[name];
        const visited = seen.get(name) ?? new Set<number>();
        visited.add(index);
        seen.set(name, visited);
        i = index;
      }
      await jobs[name](i);
    } catch (e) {
      if (!(e instanceof Miss)) throw e;
      error = e.message;
    }
    visits.push({ name, error, ms: performance.now() - t, bytes: 0 });
  }
  async function stage(users: number, seconds: number) {
    visits.length = req.length = 0;
    seen.clear();
    let t = performance.now(),
      lastCPU = cpu(),
      lastReq = 0,
      lastVisit = 0;
    const initial = lastCPU;
    let stop = false;
    const now = () => performance.now() - t;
    const report = () => {
      const current = cpu();
      out({
        phase: "sample",
        users,
        elapsed: Math.round(now() / 1000),
        ...diff(lastCPU, current),
        http: summary(req.slice(lastReq)),
        journeys: summary(visits.slice(lastVisit)),
      });
      lastCPU = current;
      lastReq = req.length;
      lastVisit = visits.length;
    };
    out({ phase: "start", users, seconds });
    if (!users) {
      for (const name of Object.keys(jobs) as Job[]) await visit(name, 0);
    } else if (mode === "mixed-reads") {
      // Pace independently of response time. Record overload instead of catching up with a burst.
      const active = new Set<Promise<void>>();
      let skipped = 0;
      for (let i = 0; i < seconds * 50 && !stop; i++) {
        const due = i * 20;
        if (now() < due) await Bun.sleep(Math.ceil(due - now()));
        if (active.size >= users || now() > due + 20) {
          skipped++;
          continue;
        }
        const task = visit(mix[i % mix.length], i).finally(() => active.delete(task));
        active.add(task);
        stop = visits.slice(-20).filter((x) => x.error).length >= 3;
      }
      await Promise.all(active);
      out({ phase: "pacing", skipped });
    } else {
      const timer = setInterval(report, 5000);
      try {
        await Promise.all(
          Array.from({ length: users }, async (_, worker) => {
            await Bun.sleep(Math.floor((1000 * worker) / users));
            for (let n = 0; now() < seconds * 1000 && !stop; n++) {
              const i = worker * 17 + n;
              await visit(mix[i % mix.length], Math.floor(i / mix.length) * 19 + (i % mix.length));
              if (visits.slice(-20).filter((x) => x.error).length >= 3) stop = true;
              if (!stop && now() < seconds * 1000) await Bun.sleep(1000 + ((i * 317) % 1000));
            }
          }),
        );
      } finally {
        clearInterval(timer);
      }
    }
    const elapsed = now() / 1000;
    out({
      phase: "end",
      users,
      seconds: elapsed,
      stopped: stop,
      ...diff(initial, cpu()),
      rps: +(req.length / elapsed).toFixed(2),
      http: summary(req),
      journeys: summary(visits),
      routes: byName(req),
      ...(broad && {
        distinct: Object.fromEntries([...seen].filter(([k]) => k !== "triage").map(([k, v]) => [k, v.size])),
      }),
      jobs: byName(visits),
    });
    if (stop || visits.some((v) => v.error)) throw new Miss("failed-journeys");
  }
  await stage(0, 0);
  const stages =
    mode === "mixed-reads"
      ? [[64, 60]]
      : mode === "quarter"
        ? [
            [64, 25],
            [96, 30],
          ]
        : mode === "broad"
          ? [
              [8, 30],
              [32, 60],
            ]
          : mode === "ramp"
            ? [
                [1, 20],
                [4, 40],
                [8, 45],
              ]
            : mode === "scale"
              ? [
                  [8, 45],
                  [16, 60],
                  [32, 60],
                ]
              : [];
  for (const [users, duration] of stages) await stage(users, duration);
}
if (import.meta.main)
  main().catch((e) => {
    out({ phase: "aborted", error: e instanceof Miss ? e.message : "check profile, target and relay" });
    process.exitCode = 1;
  });
