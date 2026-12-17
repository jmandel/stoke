// Private output. Only on a local disposable copy of the public journey import.
import { SQL } from "bun";
import { setSystemTime } from "bun:test";
import assert from "node:assert/strict";
import { Engine } from "../../../src/engine/store";
import { scanCurrent, scanAppointments } from "../../../src/engine/current";
import { calendarService } from "../../../src/calendar/service";
import {
  groupToSpace,
  joinTrackers,
  practitionerToUser,
  taskToIssue,
} from "../../../src/model";
import { compile, requestPath } from "../../../client/issues/query";
import { globalSearch, hasMore } from "../../../client/discovery";
import { load } from "./deck";

const split = process.argv[2];
assert(split === "development" || split === "validation");
const { digest, inputs } = load(split);
const url = new URL(process.env.STOKE_CAPACITY_CLONE!);
assert(
  url.hostname === "127.0.0.1" && /^\/journey_[a-f0-9]{32}$/.test(url.pathname)
);
const db = new SQL(url.href, { max: 8 });
const grant = { actor: "anonymous", epoch: "public", scopes: ["public"] };
process.env.TZ = "America/Chicago";
const now = "2026-12-14T17:00:00Z";
setSystemTime(new Date(now));
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: (req) => reader.handle(req, grant),
});
const base = server.url.origin;
const reader = new Engine(db, base + "/fhir");
const calendar = calendarService({
  upstream: reader.base,
  secret: crypto.randomUUID(),
  demo: true,
  stable: false,
  principal: async () => ({}),
  base: () => base,
  scanAppointments: (visit, window) =>
    scanAppointments(db, grant, visit, window),
  provenance: () => {
    throw Error("Read only");
  },
  wrote: () => {
    throw Error("Read only");
  },
});
async function agenda(params: URLSearchParams) {
  const result = await calendar.handle(
    new Request(base + "/api/calendar?" + params)
  );
  if (!result.ok) throw Error("Agenda HTTP " + result.status);
  return result.json();
}
async function resources(kind: string) {
  const rows: any[] = [];
  await scanCurrent(db, grant, kind, (row) => rows.push(row));
  return rows;
}
try {
  const [state] =
    await db`select definition,stamp from index_state join index_build on slot=active where building is null`;
  const counts =
    await db`select kind,count(*)::int as rows from resource where scope='public' and not deleted and kind in ('Task','Communication','Composition','Group','Practitioner','Appointment') group by kind order by kind`;
  const context = {
    me: "",
    excerpts: true,
    spaces: (await resources("Group")).map(groupToSpace).filter((s) => s.key),
    trackers: joinTrackers(await resources("Basic")).trackers,
    users: new Map(
      (await resources("Practitioner"))
        .map(practitionerToUser)
        .map((u) => [u.id, u])
    ),
  };
  assert(
    context.spaces.some((s) => s.key === "FHIRI") && context.trackers.length
  );
  await calendar.warm();
  console.log(
    JSON.stringify({
      split,
      digest,
      now,
      counts: [...counts],
      state,
      arm: "native",
    })
  );
  for (const { id, query, surface } of inputs) {
    const engine = new Engine(db, base + "/fhir");
    const start = performance.now();
    const arrivals: Record<string, number> = {};
    const ms = () => Math.round(performance.now() - start);
    let calls = 0;
    const get = (path: string) => {
      calls++;
      return engine.search(grant, path);
    };
    try {
      if (surface === "workbench") {
        const result = await get(
          requestPath(compile(query, context), 0, 50, false, true)
        );
        assert(result.total !== undefined, "Missing workbench total");
        const hits = result.entry
          .map((e) => taskToIssue(e.resource))
          .map((i) => ({
            to: "/browse/" + i.key,
            title: i.summary,
            context: [i.key, i.status, i.priority].join(" · "),
            check: {
              done: i.done,
              group: i.fields.workgroup ?? [],
              tracker: i.tracker,
            },
          }));
        console.log(
          JSON.stringify({
            id,
            total: result.total,
            groups: [
              { kind: "issues", hits, more: result.total > hits.length },
            ],
            calls,
            ms: ms(),
            failed: [],
          })
        );
        continue;
      }
      const result = await globalSearch(
        query,
        new AbortController().signal,
        context,
        (r) => {
          for (const g of r.groups)
            if (g.hits.length) arrivals[g.kind] ??= ms();
        },
        {
          get,
          agenda,
          bounded: true,
          serverExcerpts: true,
          typedElements: true,
          payloadText: true,
          issueDiscovery: true,
        }
      );
      const groups = result.groups.map((g) => ({
        kind: g.kind,
        more: hasMore(g),
        hits: g.hits.map(({ title, context, date, when, to, excerpt }) => ({
          title,
          context,
          date: date ?? when,
          to,
          excerpt,
        })),
      }));
      console.log(
        JSON.stringify({
          id,
          calls,
          ms: ms(),
          arrivals,
          groups,
          failed: result.failed,
          invalid: result.invalid,
        })
      );
    } catch (e) {
      console.log(
        JSON.stringify({
          id,
          calls,
          ms: ms(),
          failed: [surface],
          groups: [],
          error: e instanceof Error ? e.message.slice(0, 180) : "failed",
        })
      );
    }
  }
  const [end] = await db`select stamp from index_state`;
  assert.equal(end.stamp, state.stamp);
} finally {
  server.stop(true);
  await db.close();
  setSystemTime();
}
