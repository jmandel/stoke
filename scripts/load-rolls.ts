// Run on the isolated test VMs only. Creates persistent synthetic rolls on the load VM.
import { hostname } from "node:os";
import { schedule, visitResponse, visitsOf } from "../src/wiki/quarters";
import { base, accounts, api, batch, stream, stats, until, fail, log, cleanup, Fault } from "./load-live";
import { readNotification } from "../src/live/notification";

const [mode, ...rest] = process.argv.slice(2);
if (!["stoke-load", "stoke-loadgen"].includes(hostname()) || rest.length || !["smoke", "mixed"].includes(mode))
  throw Error("Expected smoke or mixed on the isolated load VMs");
const mixed = mode === "mixed",
  rooms = mixed ? 20 : 1,
  size = mixed ? 15 : 3,
  session = "2099-01-06-q2";
const starts = new Map<string, number>(),
  delivery: number[] = [],
  writes: number[] = [],
  reads: number[] = [],
  visible: number[] = [];
const now = () => performance.now();
let ready = 0,
  pending = 0,
  complete = 0;
async function makeRoom(people: string[], i: number) {
  const q = schedule("wgm-" + crypto.randomUUID(), "cf-fhiri", "LOAD ONLY room " + i, [{ id: session, title: "Q2" }]);
  await api("Questionnaire/" + q.id, "PUT", q, "u-you");
  const marks = await Promise.all(people.map((p) => visitResponse(q, p, { [session]: { mark: "present" } })));
  const expected = new Map(marks.map((m) => [m.id, m.subject.reference]));
  async function roll() {
    const b = await api("QuestionnaireResponse?questionnaire=" + encodeURIComponent(q.url + "|1") + "&_count=200");
    const found = new Set<string>();
    for (const { resource: r } of b.entry ?? []) {
      if (
        !expected.has(r.id) ||
        r.author?.reference !== expected.get(r.id) ||
        r.subject.reference !== expected.get(r.id) ||
        visitsOf(q, r)[session]?.mark !== "present"
      )
        throw new Fault("invalid mark");
      found.add(r.id);
    }
    return found;
  }
  return { q, marks, roll, expected };
}
type Room = Awaited<ReturnType<typeof makeRoom>>;
async function watch({ q, expected, roll }: Room) {
  const seen = new Set<string>(),
    displayed = new Set<string>();
  let full = false,
    scheduled = false;
  function refresh() {
    if (scheduled) return;
    scheduled = true;
    pending++;
    setTimeout(async () => {
      scheduled = false;
      try {
        const start = now(),
          found = await roll();
        reads.push(now() - start);
        for (const id of found)
          if (!displayed.has(id)) {
            displayed.add(id);
            visible.push(now() - starts.get(id)!);
          }
        if (!full && found.size === size) {
          full = true;
          complete++;
        }
      } catch (e) {
        fail(e);
      } finally {
        pending--;
      }
    }, 600);
  }
  await stream("object-activity", "focus=Questionnaire/" + q.id, undefined, mixed, (data) => {
    const n = readNotification(data);
    for (const event of n.events) {
      const id = event.focus?.split("/")[1];
      if (!id || !expected.has(id) || !starts.has(id)) throw new Fault("unexpected event");
      if (!seen.has(id)) {
        seen.add(id);
        delivery.push(now() - starts.get(id)!);
        refresh();
      }
    }
  });
  ready++;
}
async function background(start: () => void) {
  const p = Bun.spawn(["bun", "load-driver.ts", "mixed-reads"], { stdout: "pipe", stderr: "inherit" });
  let buf = "";
  for await (const chunk of p.stdout.pipeThrough(new TextDecoderStream())) {
    const lines = (buf + chunk).split("\n");
    buf = lines.pop()!;
    for (const line of lines) {
      const data = JSON.parse(line);
      log(data);
      if (data.phase === "start" && data.users) start();
    }
  }
  if (await p.exited) throw new Fault("read driver");
}
async function run() {
  await api("Group/cf-fhiri");
  await api("Practitioner/u-you");
  const people = await accounts(size);
  const groups: Room[] = [];
  for (let i = 0; i < rooms; i++) groups.push(await makeRoom(people, i));
  const viewers = people.flatMap((_, i) => groups.map((group) => ({ group, mark: group.marks[i], actor: people[i] })));
  await batch(viewers, (v) => watch(v.group));
  log({ phase: "ready", ready });
  let running = !mixed;
  const bg = mixed ? background(() => (running = true)).catch(fail) : Promise.resolve();
  await until(() => running || !!process.exitCode, 30000);
  const t = now(),
    tasks: Promise<void>[] = [];
  for (const { mark, actor } of viewers) {
    const due = t + tasks.length * 200;
    if (now() < due) await Bun.sleep(Math.ceil(due - now()));
    if (process.exitCode || now() - due > 500) {
      fail(new Fault("stopped"));
      break;
    }
    const s = now();
    starts.set(mark.id!, s);
    tasks.push(
      api("QuestionnaireResponse/" + mark.id, "PUT", mark, actor)
        .then(() => {
          writes.push(now() - s);
        })
        .catch(fail),
    );
  }
  await Promise.all(tasks);
  const target = viewers.length * size;
  await until(() => pending === 0 && delivery.length === target, 5000).catch(fail);
  const seconds = (now() - t) / 1000;
  await bg;
  let stored = 0;
  for (const g of groups) stored += (await g.roll()).size;
  log({
    phase: "rolls",
    seconds,
    stored,
    complete,
    writeMs: stats(writes),
    deliveryMs: stats(delivery),
    visibleMs: stats(visible),
    refreshMs: stats(reads),
  });
  if (
    stored !== viewers.length ||
    writes.length !== stored ||
    visible.length !== target ||
    delivery.length !== target ||
    complete < viewers.length
  )
    throw new Fault("incomplete");
}
try {
  await run();
} catch (e) {
  fail(e);
} finally {
  await cleanup();
}
