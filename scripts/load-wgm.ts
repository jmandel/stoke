// Protocol-level WGM load. Only send synthetic edits to the isolated test deployment.
import { hostname } from "node:os";
import * as Y from "yjs";
import { Awareness, encodeAwarenessUpdate } from "y-protocols/awareness";
import { docBundle, docParams, fromBase64, hashText, readDoc, type DocCode } from "../src/live/doc";
import {
  useRehearsalProxy,
  base,
  accounts,
  api,
  batch,
  stream,
  stats,
  until,
  fail,
  log,
  cleanup,
  Fault,
} from "./load-live";
import { seedDoc } from "../src/wiki/coedit";
import { draft } from "./wgm-draft";
import { pageWork } from "./wgm-pages";
import { issueWork } from "./wgm-issues";
const [stage, ...extra] = process.argv.slice(2);
const sustained = !!process.env.STOKE_WGM_REHEARSAL && stage === "sustained";
const quarter = !!process.env.STOKE_WGM_REHEARSAL && stage === "quarter";
const distinct = quarter || (!!process.env.STOKE_WGM_REHEARSAL && stage === "distinct");
const mode = sustained || distinct ? "community" : stage;
if (process.env.STOKE_WGM_REHEARSAL && ["pair", "community"].includes(mode) && !extra.length) useRehearsalProxy();
else if (
  !["stoke-load", "stoke-loadgen"].includes(hostname()) ||
  extra.length ||
  !["smoke", "session", "community"].includes(mode)
)
  throw Error("Use smoke, session or community on the isolated load VMs");
const full = mode !== "smoke",
  groups = mode === "pair" ? 2 : full ? 20 : 1,
  seconds = quarter ? 5400 : sustained ? 180 : mode === "pair" ? 36 : full ? 72 : 12,
  followers = full ? 20 : 2;
const now = () => performance.now();
let retries = 0, duplicates = 0;
const sent = new Map<string, {at:number; received:number; room:string}>(),
  peer: number[] = [],
  save: number[] = [],
  post: number[] = [],
  joins: number[] = [];
let awareness = 0,
  verified = 0,
  expected = 0;
const docs: Y.Doc[] = [];
type Room = Awaited<ReturnType<typeof draft>>;
function tab(r: Room, who: string, slot: number) {
  const leader = slot === 0;
  const y = new Y.Doc(),
    session = crypto.randomUUID();
  docs.push(y);
  const origin = leader ? r.lineage : crypto.randomUUID();
  if (leader) Y.applyUpdate(y, r.seed);
  const text = y.getText("markdown"),
    presence = new Awareness(y);
  async function send(code: DocCode, update?: Uint8Array, hash?: string) {
    const b = docBundle({
      doc: r.doc,
      session,
      lineage: code === "join" ? origin : r.lineage,
      code,
      update,
      base: r.baseRef(),
      hash,
      state: code === "join" ? Y.encodeStateVector(y) : undefined,
    });
    const start = now();
    // Only resend the identical edit, presence clock or announcement of
    // an already committed base/hash. The leader serializes checkpoints.
    // Never replay a draft write or a vote after an ambiguous result.
    let result;
    for (let attempt = 0; ; attempt++) {
      try {
        result = await api("$process-message", "POST", b, who);
        break;
      } catch (error) {
        if (code === "join" || !(error instanceof Fault) ||
            error.message !== "POST $process-message transport" || attempt >= 2) throw error;
        log({phase: "retry", code, attempt: attempt + 1, retries: ++retries});
        await Bun.sleep(attempt === 0 ? 100 : 300);
      }
    }
    if (code === "join") joins.push(now() - start);
    if (code === "update") post.push(now() - start);
    return result;
  }
  async function open() {
    await stream("doc-update", "doc=" + r.doc, who, full, (data) => {
      const m = readDoc(data.data);
      if (!m || m.doc !== r.doc || m.lineage !== r.lineage) throw new Fault("wrong draft");
      if (m.session === session) return;
      if (m.code === "awareness") awareness++;
      if (m.code === "update" && m.update) {
        const t = sent.get(Buffer.from(m.update).toString("base64"));
        if (!t || t.room !== r.doc) throw new Fault("unknown update");
        // At most 23 participants per room. Count a peer only once per edit.
        if (t.received & (1 << slot)) { duplicates++; return; }
        t.received |= 1 << slot;
        Y.applyUpdate(y, m.update);
        peer.push(now() - t.at);
      }
    });
    const answer = docParams(await send("join", leader ? r.seed : seedDoc(r.title, r.text, origin)));
    if (answer.get("lineage")?.valueString !== r.lineage) throw new Fault("join lineage");
    Y.applyUpdate(y, fromBase64(answer.get("update").valueBase64Binary));
  }
  async function renew() {
    presence.setLocalState({
      session,
      editor: true,
      user: { who },
      cursor: { anchor: text.length, head: text.length },
    });
    await send("awareness", encodeAwarenessUpdate(presence, [y.clientID]));
  }
  async function type(peers: number) {
    const vector = Y.encodeStateVector(y);
    text.insert(text.length, " note");
    const update = Y.encodeStateAsUpdate(y, vector);
    sent.set(Buffer.from(update).toString("base64"), {at:now(), received:0, room:r.doc});
    expected += peers;
    await send("update", update);
  }
  async function checkpoint() {
    const s = now(),
      value = text.toString();
    await r.checkpoint(Y.encodeStateAsUpdate(y), value);
    await send("checkpoint", undefined, hashText(r.title, value));
    save.push(now() - s);
  }
  return { who, open, type, renew, text, checkpoint };
}
async function run() {
  const people = await accounts(distinct ? groups * followers + Math.floor(groups * 2.5) : groups * 3 + followers);
  let nextPerson = 0;
  const rooms = [];
  for (let i = 0; i < groups; i++) {
    const writers = 2 + (i % 2),
      owner = distinct ? nextPerson : i * 3;
    const r = await draft(base, people[owner], i);
    const tabs = Array.from({ length: writers + followers }, (_, j) =>
      tab(r, people[distinct ? nextPerson++ : j < writers ? owner + j : groups * 3 + j - writers], j),
    );
    rooms.push({ r, writers, tabs });
  }
  const all = rooms.flatMap((x) => x.tabs);
  const identities = new Set(all.map(t => t.who));
  if (all.some(t => !t.who) || (distinct && identities.size !== all.length)) throw new Fault("invalid room identities");
  await batch(rooms, (x) => x.tabs[0].open());
  await batch(
    rooms.flatMap((x) => x.tabs.slice(1)),
    (x) => x.open(),
  );
  log({ phase: "joined", tabs: all.length, identities: identities.size, chars: rooms[0].r.text.length, joinMs: stats(joins) });
  let release!: () => void,
    waiting = false;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const issues = issueWork(
    base,
    seconds,
    rooms.map((r) => r.tabs.map((t) => t.who)),
    () => {
      waiting = true;
      return gate;
    },
  ).catch((e) => {
    waiting = true;
    throw e;
  });
  issues.catch(() => {});
  await until(() => waiting, quarter ? 600000 : 30000);
  const start = now();
  release();
  if (quarter) log({phase:"started", at: new Date().toISOString(), seconds, groups, participants: all.length});
  const missed: number[] = [];
  async function pace(offset: number, interval: number, job: () => Promise<void>) {
    for (let at = offset; at < seconds * 1000; at += interval) {
      if (process.exitCode) return;
      const delay = start + at - now();
      if (delay > 0) await Bun.sleep(Math.ceil(delay));
      const lag = now() - start - at;
      if (lag > 2000) {
        if (!quarter || lag > 30000) throw new Fault("pacing lag");
        // Preserve the deadline and all scheduled jobs. A late tick must
        // not prevent us from checking the final state of a long session.
        missed.push(lag);
      }
      await job();
    }
  }
  const work = rooms.flatMap(({ writers, tabs }, i) => [
    pace(10000 + i * 83, 10000, tabs[0].checkpoint),
    ...tabs.flatMap((t, j) =>
      j < writers
        ? [
            pace((i * 43 + j * 317) % 1000, 1000, async () => {
              await Promise.all([t.type(tabs.length - 1), t.renew()]);
            }),
          ]
        : [pace((i * 271 + j * 179) % 5000, 5000, t.renew)],
    ),
  ]);
  if (quarter) work.push(pace(60000, 60000, async () => {
    log({phase: "progress", elapsed: Math.round((now()-start)/1000), delivered: peer.length,
      expected, missed: missed.length, checkpoints: save.length, rssMiB: Math.round(process.memoryUsage().rss / 1048576)});
  }));
  // One in ten participants also uses a separate tab for page discovery.
  if (mode === "community")
    work.push(
      pageWork(
        all.filter((_, i) => i % 10 === 0).map((t) => t.who),
        start,
        seconds,
      ),
    );
  await Promise.all(
    [issues, ...work].map((task) =>
      task.catch((e) => {
        if (e instanceof Error && /^[a-zA-Z -]+( HTTP \d+)?$/.test(e.message)) fail(new Fault(e.message));
        else fail(e);
      }),
    ),
  );
  await until(() => peer.length === expected, 6000).catch(fail);
  log({
    phase: "typing",
    elapsed: (now() - start) / 1000,
    expected,
    awareness, retries, duplicates, missedMs: stats(missed),
    post: stats(post),
    peer: stats(peer),
    checkpoints: stats(save),
  });
  // An interrupted schedule leaves fewer edits than planned even when all
  // replicas agree. Report that separately and never checkpoint a failed run.
  const split = rooms.filter(({ tabs }) => {
    const value = tabs[0].text.toString();
    return tabs.some(t => t.text.toString() !== value);
  }).length;
  const incomplete = rooms.filter(({ r, tabs, writers }) =>
    tabs[0].text.toString() !== r.text + " note".repeat(writers * seconds)
  ).length;
  log({ phase: "replicas", split, incomplete });
  if (split) throw new Fault("diverged");
  if (incomplete) throw new Fault("incomplete typing schedule");
  if (process.exitCode) return;
  for (const { r, tabs } of rooms) {
    const value = tabs[0].text.toString();
    await tabs[0].checkpoint();
    await r.verify(value);
    verified++;
  }
  log({ phase: "verified", verified });
  if (missed.length) fail(new Fault("pacing lag"));
}
try {
  await run();
} catch (e) {
  if (e instanceof Error && /^[a-zA-Z -]+( HTTP \d+)?$/.test(e.message)) fail(new Fault(e.message));
  else fail(e);
} finally {
  await cleanup();
  for (const d of docs) d.destroy();
}
