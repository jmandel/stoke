// Only verified public dates are eligible. The demo can supplement them with
// approved Zoom paths and invited groups, never raw signed-in HTML.
import { approvedLinks, includeListLabels } from "./calendar-links";
import type { DemoLink } from "./calendar-links";
import { Database } from "bun:sqlite";
import { resolve, dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { NS, SYS_SPACE_KEY } from "../src/model";
import { scanPages } from "../src/scan";
import { toAppointment, zone } from "../src/calendar/model";
import { importedId, reconcile, stamp, verifyProof } from "./calendar-refresh";
import { catalog } from "../src/calendar/store";
import type { Owner, Call, Rule } from "../src/calendar/types";

const local = new Intl.DateTimeFormat("sv-SE", {
  timeZone: zone,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});
export function instant(et: string) {
  const target = Date.parse(et + "Z");
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(et) || !Number.isFinite(target))
    throw Error("Invalid calendar wall time");
  for (const offset of [4, 5]) {
    const time = new Date(target + offset * 3600000);
    if (local.format(time).replace(" ", "T") === et) return time.toISOString();
  }
  throw Error("Impossible calendar wall time");
}
export function boundaries(data: Record<string, string>) {
  const days = new Set<string>();
  for (const n of [1, 2]) {
    const start = Date.parse(
      data["WGM" + n + "STARTDATE"]?.replaceAll("/", "-") + "T00:00Z"
    );
    const end = Date.parse(
      data["WGM" + n + "ENDDATE"]?.replaceAll("/", "-") + "T00:00Z"
    );
    if (!(start <= end && end - start <= 14 * 86400000)) continue;
    for (let d = start; d <= end; d += 86400000)
      days.add(new Date(d).toISOString().slice(0, 10));
  }
  return [...days].sort();
}

type Row = {
  id: number;
  group_id: number;
  group_name: string;
  listserv: string;
  title: string;
  start_et: string;
  minutes: number;
  status: string;
};
function safe(label: string) {
  const s = label?.trim() ?? "";
  return /(?:https?:|www\.|@|\b(?:password|passcode|pwd|pin)\b|\d{7,})/i.test(s)
    ? undefined
    : s || undefined;
}
type Run = { ids: number[]; frequency: Rule["frequency"]; until: string };
type Slot = Pick<Call, "series" | "rule" | "recurrenceId" | "isTemplate">;
export function appointment(
  row: Row,
  owner: Owner,
  slot?: Slot,
  details?: Pick<Call, "join" | "invites">
) {
  if (
    !Number.isInteger(row.minutes) ||
    !Number.isSafeInteger(row.id) ||
    !["", "CANCEL"].includes(row.status)
  )
    throw Error("Unexpected calendar record");
  const list = safe(row.listserv);
  const r = toAppointment(
    {
      ...slot,
      join: details?.join,
      invites: details?.invites,
      id: (slot?.isTemplate ? "hl7-series-" : "hl7-call-") + row.id,
      version: "",
      owner: owner.id,
      ownerName: owner.name,
      space: owner.space,
      title:
        safe(row.title) ||
        (list && list !== "Primary List" ? list : owner.name),
      start: instant(row.start_et),
      minutes: Math.max(0, row.minutes),
      list,
      source: slot?.isTemplate ? undefined : row.id,
      cancelled: !slot?.isTemplate && row.status === "CANCEL",
      audience: "public",
    },
    ""
  );
  if (row.minutes <= 0)
    r.extension.push({
      url: NS + "/StructureDefinition/calendar-source-minutes",
      valueInteger: row.minutes,
    });
  return stamp(r);
}

export function prepare(
  rows: Row[],
  ids: Set<number>,
  map: Map<number, { space: string | null }>,
  spaces: Map<string, string>,
  wgm: Record<string, string>,
  runs: Run[] = [],
  links: DemoLink[] = []
) {
  const details = approvedLinks(rows, ids, links);
  const slots = new Map<number, Slot>();
  const templates = new Map<number, Rule>();
  for (const run of runs) {
    if (run.ids.length < 2) throw Error("Invalid public recurrence");
    templates.set(run.ids[0], { frequency: run.frequency, until: run.until });
    run.ids.forEach((id, index) => {
      if (!ids.has(id) || slots.has(id))
        throw Error("Unverified or ambiguous series member");
      slots.set(id, {
        series: "hl7-series-" + run.ids[0],
        recurrenceId: index + 1,
      });
    });
  }
  const hosts = new Map<string, Owner>();
  const resources: any[] = [];
  let invalidDuration = 0;
  for (const row of rows) {
    if (!ids.has(row.id)) continue;
    const id = String(row.group_id);
    let owner = hosts.get(id);
    if (!owner) {
      const key = map.get(row.group_id)?.space;
      const space =
        key && spaces.get(key) === "cf-" + key.toLowerCase() ? key : undefined;
      owner = {
        id,
        name: safe(row.group_name) || "Host " + id,
        space,
        lists: [],
      };
      hosts.set(id, owner);
    }
    const list = safe(row.listserv);
    if (list && !owner.lists!.includes(list)) owner.lists!.push(list);
    if (row.minutes <= 0) invalidDuration++;
    resources.push(
      appointment(row, owner, slots.get(row.id), details.get(row.id))
    );
    const rule = templates.get(row.id);
    if (rule)
      resources.push(appointment(row, owner, { rule, isTemplate: true }));
  }
  if (resources.length !== ids.size + templates.size)
    throw Error("Incomplete public appointment set");
  includeListLabels(hosts, details);
  const info = catalog([...hosts.values()], boundaries(wgm));
  return {
    resources,
    info,
    stats: {
      owners: hosts.size,
      spaceHosts: [...hosts.values()].filter((o) => o.space).length,
      appointments: resources.length,
      dates: ids.size,
      series: runs.length,
      meetingLinks: [...details.values()].filter((d) => d.join).length,
      invitedDates: [...details.values()].filter((d) => d.invites?.length)
        .length,
      seriesDates: slots.size,
      omitted: rows.length - ids.size,
      invalidDuration,
      cancelled: resources.filter((r) => r.status === "cancelled").length,
    },
  };
}

async function main() {
  const [base, ...args] = Bun.argv.slice(2);
  const arg = (flag: string) =>
    args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined;
  const input = arg("--db"),
    proof = arg("--public-ids");
  if (!base || !input || !proof)
    throw Error(
      "Usage: bun scripts/import-calls.ts http://127.0.0.1:8196/fhir --db PATH --public-ids PATH [--owners PATH] [--dry-run]"
    );
  const url = new URL(base);
  if (
    !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
    url.pathname.replace(/\/$/, "") !== "/fhir" ||
    url.search ||
    url.hash ||
    url.username ||
    url.password
  )
    throw Error("Use local HAPI");
  const get = async (path: string) => {
    const r = await fetch(base.replace(/\/$/, "") + "/" + path, {
      redirect: "error",
      headers: { accept: "application/fhir+json", "cache-control": "no-cache" },
    });
    if (r.status === 404 && path === "Basic/calendar-directory") return null;
    if (!r.ok) throw Error("HAPI read failed " + r.status);
    return r.json();
  };
  const ids = await Bun.file(proof).json();
  if (
    !Array.isArray(ids) ||
    !ids.length ||
    !ids.every((v) => Number.isSafeInteger(v) && v > 0)
  )
    throw Error("Expected public calendar ID array");
  const ownersFile = resolve(
    arg("--owners") ?? resolve(dirname(input), "../calls/owners.ts")
  );
  const { owners } = await import(pathToFileURL(ownersFile).href);
  const db = new Database(input, { readonly: true });
  db.exec("BEGIN");
  const rows = db
    .query(
      "SELECT id,group_id,group_name,listserv,title,start_et,minutes,status FROM calls ORDER BY id"
    )
    .all() as Row[];
  const dateData = db
    .query("SELECT data FROM raw_items WHERE kind='call-wgm' AND id='current'")
    .get() as { data: Uint8Array } | null;
  const marker = db
    .query(
      "SELECT data FROM raw_items WHERE kind='call-public-proof' AND id='current'"
    )
    .get() as { data: Uint8Array } | null;
  const groups = db
    .query(
      "SELECT data FROM raw_items WHERE kind='call-public-series' AND id='current'"
    )
    .get() as { data: Uint8Array } | null;
  const overlay = db
    .query(
      "SELECT data FROM raw_items WHERE kind='call-demo-links' AND id='current' AND fetched_at >= (SELECT fetched_at FROM raw_items WHERE kind='call-public-proof' AND id='current')"
    )
    .get() as { data: Uint8Array } | null;
  db.close();
  const links: DemoLink[] = overlay
    ? JSON.parse(Buffer.from(Bun.zstdDecompressSync(overlay.data)).toString())
    : [];
  const runs: Run[] = groups
    ? JSON.parse(Buffer.from(Bun.zstdDecompressSync(groups.data)).toString())
    : [];
  verifyProof(
    rows,
    ids,
    marker &&
      JSON.parse(Buffer.from(Bun.zstdDecompressSync(marker.data)).toString()),
    runs
  );
  const wgm = dateData
    ? JSON.parse(Buffer.from(Bun.zstdDecompressSync(dateData.data)).toString())
    : {};
  const spaces = new Map<string, string>();
  for await (const groups of scanPages(
    "Group?_count=500&_elements=id,identifier",
    get
  )) {
    for (const g of groups) {
      const k = g.identifier?.find(
        (i: any) => i.system === SYS_SPACE_KEY
      )?.value;
      if (k) spaces.set(k, g.id);
    }
  }
  const { resources, info, stats } = prepare(
    rows,
    new Set<number>(ids),
    owners,
    spaces,
    wgm,
    runs,
    links
  );
  if (!resources.length) throw Error("No matching public records");
  console.log(stats);
  const existing: any[] = [];
  for await (const page of scanPages("Appointment?_count=500", get, 2))
    existing.push(...page.filter((r) => importedId(r.id)));
  const plan = await reconcile(
    resources,
    info,
    existing,
    await get("Basic/calendar-directory"),
    get
  );
  console.log(plan.stats);
  if (plan.resetRequired) {
    console.error(
      "Clean HAPI reset required. Withdrawn public metadata would remain accessible in history. No writes made."
    );
    process.exitCode = 3;
    return;
  }
  if (args.includes("--dry-run")) return;
  const { versions } = plan;
  const origins = new Set(runs.map((r) => "hl7-series-" + r.ids[0]));
  const pending = plan.pending.filter((r) => !origins.has(r.id));
  const send = async (batch: any[]) => {
    const body = {
      resourceType: "Bundle",
      type: "transaction",
      entry: batch.map((resource) => ({
        resource,
        request: {
          method: "PUT",
          ifMatch: versions.has(resource.id)
            ? 'W/"' + versions.get(resource.id) + '"'
            : undefined,
          url: resource.resourceType + "/" + resource.id,
        },
      })),
    };
    const r = await fetch(base, {
      method: "POST",
      redirect: "error",
      headers: {
        accept: "application/fhir+json",
        "content-type": "application/fhir+json",
        prefer: "return=minimal",
      },
      body: JSON.stringify(body),
    });
    if (!r.ok)
      throw Error(
        "Transaction HTTP " + r.status + " starting at " + batch[0].id
      );
    const result = (await r.json()) as any;
    if (
      result.entry?.length !== batch.length ||
      result.entry.some((e: any) => !/^2/.test(e.response?.status))
    )
      throw Error("Incomplete import at " + batch[0].id);
  };
  if (plan.catalogChanged) await send([info]);
  // HAPI validates child references at transaction time, including a fresh seed.
  const first = plan.pending.filter((r) => origins.has(r.id));
  for (let i = 0; i < first.length; i += 100)
    await send(first.slice(i, i + 100));
  let cursor = 0,
    done = 0;
  async function worker() {
    while (cursor < pending.length) {
      const chunk = pending.slice(cursor, (cursor += 100));
      await send(chunk);
      done += chunk.length;
      if (done % 1000 === 0 || done === pending.length)
        console.log("Committed", done);
    }
  }
  await Promise.all([worker(), worker()]);
  const outstanding = new Set(resources.map((r) => r.id));
  for await (const page of scanPages(
    "Appointment?_count=500&_elements=id",
    get,
    2
  ))
    for (const r of page)
      if (!outstanding.delete(r.id) && importedId(r.id))
        throw Error(
          "Unexpected imported record during verification. Stop calendar writes and refresh again."
        );
  if (outstanding.size)
    throw Error("Missing " + outstanding.size + " appointments");
  console.log("Verified", resources.length, "calendar IDs");
}
if (import.meta.main) await main();
