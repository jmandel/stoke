// Per-group issue workload for the isolated WGM driver. Only tasks created in this run are changed.
import { base as target, readOnceMore } from "./load-live";
import { responseFrom, type PrefillValues } from "../src/forms/model";

type Resource = Record<string, any>;
function state(r: Resource) {
  return r.businessStatus?.coding?.[0]?.code;
}
function key(r: Resource) {
  return r.identifier?.find((i: Resource) => /^FHIR-\d+$/.test(i.value))?.value;
}
function stats(times: number[]) {
  times.sort((a, b) => a - b);
  const p = (q: number) => Math.round(times[Math.ceil(q * times.length) - 1] ?? 0);
  return { n: times.length, p50: p(0.5), p95: p(0.95), max: p(1) };
}
export async function issueWork(
  base: string,
  seconds: number,
  attendees: string[][],
  ready: () => Promise<void>,
): Promise<void> {
  const groups = attendees.length;
  if (
    !target ||
    base !== target ||
    attendees.some((a) => a.length < 1 || a.length > 23) ||
    !(seconds > 0 && seconds <= 5400 && groups > 0 && groups <= 20 && Number.isInteger(groups))
  )
    throw Error("Invalid WGM test setup");
  const reads = Math.max(1, Math.round((groups * seconds) / 36));
  const decisions = Math.ceil((groups * seconds) / 360);
  const timings: Record<string, number[]> = {};
  const now = () => performance.now();
  const run = "LOAD ONLY WGM " + crypto.randomUUID();
  async function api(
    route: string,
    path: string,
    body?: Resource,
    version?: string,
    actor = "u-you",
  ): Promise<Resource> {
    const t = now();
    const request = () => fetch(base + path, {
      redirect: "error",
      // Use a fresh connection for writes that cannot safely be replayed.
      ...(body ? { keepalive: false } : {}),
      signal: AbortSignal.timeout(15000),
      method: route === "membership" ? "PUT" : body ? "POST" : "GET",
      headers: {
        accept: "application/fhir+json",
        "content-type": "application/fhir+json",
        "x-stoke-acting-as": actor,
        ...(version ? { "If-Match": 'W/"' + version + '"' } : {}),
      },
      body: JSON.stringify(body),
    });
    const r = body || route === "membership" ? await request() : await readOnceMore(route, request);
    if (!r.ok) throw Error(route + " HTTP " + r.status);
    const obj = (await r.json()) as Resource;
    (timings[route] ??= []).push(now() - t);
    return obj;
  }
  async function step(code: string, values: PrefillValues, target?: Resource) {
    if (
      target &&
      (!target.description?.startsWith(run) || !target.meta?.versionId || !/^[a-zA-Z0-9.-]{1,64}$/.test(target.id))
    )
      throw Error("Wrong WGM issue");
    const prefix = target ? "Task/" + target.id : "Task";
    const parameter: Resource[] = [{ name: "transition", valueCode: code }];
    if (!target)
      parameter.push({ name: "tracker", valueString: "FHIR" }, { name: "space", valueString: "Group/cf-fhiri" });
    const request = { resourceType: "Parameters", parameter };
    const form = await api(code + "Form", prefix + "/$populate", request);
    const q = form.parameter.find((x: Resource) => x.name === "questionnaire").resource;
    const qr = responseFrom(q, values, target ? { subject: { reference: prefix } } : {});
    parameter.push({ name: "questionnaireResponse", resource: qr });
    const result = await api(code, prefix + (target ? "/$transition" : "/$create"), request, target?.meta.versionId);
    if (
      result.resourceType !== "Task" ||
      !key(result) ||
      !result.description?.startsWith(run) ||
      (target && result.id !== target.id)
    )
      throw Error("Invalid issue response");
    return result;
  }
  // The older load seed lacks demo members. Give the synthetic recorder a normal group membership.
  const space = await api("space", "Group/cf-fhiri");
  const reference = "Practitioner/u-you";
  let addedVersion: string | undefined;
  if (!space.member?.some((m: Resource) => m.entity.reference === reference)) {
    const change = await api(
      "membership",
      "Group/cf-fhiri",
      { ...space, member: [...(space.member ?? []), { entity: { reference } }] },
      space.meta.versionId,
    );
    addedVersion = change.meta?.versionId;
    if (!addedVersion) throw Error("Missing membership version");
  }
  try {
    await execute();
  } finally {
    // Undo only our own change. If another writer changed the group, let
    // the version precondition fail instead of reverting their update.
    if (addedVersion) await api("membership", "Group/cf-fhiri", space, addedVersion);
  }

  async function execute() {
    const fixtures: Resource[] = [];
    for (let i = 0; i < decisions; i++) {
      const task = await step("create", {
        summary: run + " " + i,
        type: "change-request",
        workgroup: "FHIR Infrastructure",
        specification: "FHIR-core",
        description: "Synthetic specification change for the isolated workload.",
      });
      if (state(task) !== "submitted") throw Error("Invalid new issue state");
      fixtures.push(task);
    }
    async function resolve(i: number) {
      const disposition = {
        resolution: "persuasive",
        resolutiondescription: "Synthetic proposal for the isolated workload.",
      };
      const proposed = await step("propose", disposition, fixtures[i]);
      if (state(proposed) !== "triaged") throw Error("Invalid proposal state");
      const saved = await step(
        "resolve-change",
        {
          ...disposition,
          resolutiondescription: "Synthetic decision recorded in minutes.",
          vote: {
            votemover: "Load chair",
            voteseconder: "Load recorder",
            votefor: 15,
            voteagainst: 0,
            voteabstain: 1,
            votedate: new Date().toISOString().slice(0, 10),
          },
        },
        proposed,
      );
      const read = await api("verify", "Task/" + saved.id);
      if (
        read.id !== saved.id ||
        read.meta.versionId !== saved.meta.versionId ||
        state(read) !== "resolved-change-required"
      )
        throw Error("Resolution not confirmed");
      return saved;
    }
    const lists: Resource[][] = [];
    async function browse(i: number) {
      const group = i % groups;
      const n = Math.floor(i / groups);
      if (n % 10 === 0 || !lists[group]) {
        const status = encodeURIComponent("https://stoke.exe.xyz/fhir/CodeSystem/workflow-state|triaged");
        const page = await api(
          "filter",
          "Task?tracker=Basic/tracker-fhir&business-status=" +
            status +
            "&_sort=-modified,_id&_total=accurate&_count=50&_offset=" +
            50 * ((group + Math.floor(n / 10)) % 8),
        );
        const rows: Resource[] = page.entry?.map((e: Resource) => e.resource) ?? [];
        if (!rows.length || rows.some((x) => state(x) !== "triaged" || !key(x))) throw Error("Invalid issue list");
        lists[group] = rows;
      }
      // Every tenth agenda item is one of our synthetic tasks. The whole room
      // opens it before the recorder proposes and records the vote.
      const decision = decisionsAt.get(i);
      const list = lists[group];
      const choice = decision === undefined ? list[(n * 7 + group) % list.length] : fixtures[decision];
      await Promise.all(
        attendees[group].map(async (actor, j) => {
          // Followers click the same link over the next 1.2 seconds.
          if (j) await Bun.sleep(Math.round((1200 * j) / (attendees[group].length - 1)));
          const started = now();
          const get = (name: string, path: string) => api(name, path, undefined, undefined, actor);
          const detail = await get("detail", "Task?identifier=" + key(choice) + "&_count=2");
          if (detail.entry?.length !== 1 || detail.entry[0].resource.id !== choice.id) throw Error("Issue mismatch");
          const ref = "Task/" + choice.id;
          await Promise.all([
            get("comments", "Communication?part-of=" + ref + "&_sort=-sent&_count=100"),
            get("attachments", "DocumentReference?related=" + encodeURIComponent(ref) + "&status=current&_count=100"),
          ]);
          (timings.view ??= []).push(now() - started);
        }),
      );
      if (decision !== undefined) {
        const saved = await resolve(decision);
        // The issue-detail query was just cached for the whole room. A reader
        // reopening that same link after the vote must see the new version.
        await Promise.all(
          attendees[group].map(async (actor) => {
            const result = await api(
              "afterVote",
              "Task?identifier=" + key(choice) + "&_count=2",
              undefined,
              undefined,
              actor,
            );
            const row = result.entry?.[0]?.resource;
            if (
              result.entry?.length !== 1 ||
              row?.id !== saved.id ||
              row.meta?.versionId !== saved.meta.versionId ||
              state(row) !== "resolved-change-required"
            )
              throw Error("Stale issue after vote");
          }),
        );
      }
    }
    const decisionsAt = decisionSlots(reads, decisions, groups);
    await ready();
    const t = now();
    // Independent room clocks. Keep the arrival rate even during slow decisions.
    await Promise.all(
      attendees.map(async (_, g) => {
        for (let i = g; i < reads; i += groups) {
          const wait = t + (i * seconds * 1000) / reads - now();
          if (wait > 0) await Bun.sleep(Math.ceil(wait));
          if (process.exitCode) throw Error("Session interrupted");
          await browse(i);
        }
      }),
    );
    console.log(
      JSON.stringify({
        phase: "issues",
        agendaItems: reads,
        views: timings.view.length,
        elapsed: (now() - t) / 1000,
        resolved: decisions,
        ms: Object.fromEntries(Object.entries(timings).map(([route, times]) => [route, stats(times)])),
      }),
    );
  }
}

// A fixed global stride of 10 in 20 rooms gives every vote to just two
// groups. Distribute decisions across room clocks and stagger their phases.
export function decisionSlots(reads: number, decisions: number, groups: number) {
  const slots = new Map<number, number>();
  for (let i = 0; i < decisions; i++) {
    const room = i % groups;
    const round = Math.floor(i / groups);
    const count = Math.ceil((decisions - i % groups) / groups);
    const length = Math.ceil((reads - room) / groups);
    const phase = ((room % 10) + 0.5) / 10;
    const at = room + groups * Math.floor((round + phase) * length / count);
    if (at >= reads || slots.has(at)) throw Error("Invalid decision schedule");
    slots.set(at, i);
  }
  return slots;
}
