import { SQL, type ServerWebSocket } from "bun";
import * as Y from "yjs";
import { fields, initial, invalid, isText, questionnaire, readValues, response, valuesOf, type Values } from "./model";

const db = new SQL({ url: "postgres://postgres:" + process.env.POSTGRES_PASSWORD + "@127.0.0.1:55476/postgres" });
await db`CREATE TABLE IF NOT EXISTS qr_pages (id text PRIMARY KEY, draft jsonb NOT NULL, crdt text NOT NULL, published jsonb NOT NULL)`;
const root = import.meta.dir;
const build = await Bun.build({
  entrypoints: [root + "/main.tsx"],
  target: "browser",
  minify: true,
  define: { "process.env.NODE_ENV": '"production"' },
});
if (!build.success) throw new Error(build.logs.join("\n"));
const js = build.outputs.find((x) => x.path.endsWith(".js"))!;
const b64 = (a: Uint8Array) => Buffer.from(a).toString("base64");
const bytes = (s: string) => Buffer.from(s, "base64");
type Socket = ServerWebSocket<{ room: Room; presence?: string; client?: number; name?: string }>;
const names = ["Sam", "Alex", "Nora", "Theo", "Kit", "Ari"];
class Room {
  doc = new Y.Doc();
  typed: Values = { ...initial };
  rev = 1;
  published: any;
  peers = new Set<Socket>();
  tail = Promise.resolve();
  constructor(public id: string) {}
  run<T>(f: () => Promise<T>) {
    const task = this.tail.then(f);
    this.tail = task.then(
      () => {},
      () => {},
    );
    return task;
  }
  get draft() {
    return response(this.id, readValues(this.doc, this.typed), this.rev);
  }
  async init() {
    const [row] = await db`select * from qr_pages where id=${this.id}`;
    if (row) {
      Y.applyUpdate(this.doc, bytes(row.crdt));
      this.typed = valuesOf(row.draft);
      this.rev = Number(row.draft.meta.versionId);
      this.published = row.published;
    } else {
      for (const f of fields.filter(isText)) this.doc.getText(f.linkId).insert(0, initial[f.linkId]);
      this.published = response(this.id, initial, 1, true);
      await this.save();
    }
    return this;
  }
  async save() {
    const state = b64(Y.encodeStateAsUpdate(this.doc));
    await db`insert into qr_pages values(${this.id},${db.json(this.draft)},${state},${db.json(this.published)}) on conflict(id) do update set draft=excluded.draft,crdt=excluded.crdt,published=excluded.published`;
  }
  send(data: any, skip?: Socket) {
    const json = JSON.stringify(data);
    for (const p of this.peers) if (p !== skip) p.send(json);
  }
  snapshot() {
    return {
      type: "state",
      draft: this.draft,
      state: b64(Y.encodeStateAsUpdate(this.doc)),
      published: this.published,
      typed: this.typed,
      rev: this.rev,
    };
  }
  async commit(extra: any = {}) {
    this.rev++;
    // Keep the last persisted state authoritative even after a failed checkpoint.
    try {
      await this.save();
    } catch (e) {
      rooms.delete(this.id);
      for (const p of this.peers) p.close(1011, "Checkpoint failed");
      throw e;
    }
    this.send({ ...this.snapshot(), ...extra });
  }
  async change(ws: Socket, m: any) {
    if (!this.peers.has(ws)) return;
    if (m.type === "state") {
      const before = b64(Y.encodeStateVector(this.doc));
      const prior = JSON.stringify(this.draft);
      Y.applyUpdate(this.doc, bytes(m.state));
      if (before !== b64(Y.encodeStateVector(this.doc)) || prior !== JSON.stringify(this.draft)) await this.commit();
    } else if (m.type === "typed") {
      const field = fields.find((f) => f.linkId === m.key && !isText(f));
      if (!field || typeof m.value !== "string" || invalid(field, m.value)) throw Error("Invalid field value");
      if (this.typed[m.key] !== m.old && this.typed[m.key] !== m.value) {
        ws.send(JSON.stringify({ type: "conflict", key: m.key, value: m.value }));
      } else if (this.typed[m.key] !== m.value) {
        this.typed[m.key] = m.value;
        await this.commit();
      }
    } else if (m.type === "publish") {
      if (m.rev !== this.rev) throw Error("Someone edited the draft. Review the latest changes before publishing.");
      const all = readValues(this.doc, this.typed);
      if (fields.some((f) => invalid(f, all[f.linkId]))) throw Error("Complete the required answers first.");
      this.published = response(this.id, all, this.rev + 1, true);
      await this.commit({ promoted: true });
    } else throw Error("Unknown edit");
    ws.send(JSON.stringify({ type: "ack", key: m.ack }));
  }
  async patch(req: Request) {
    const params = (await req.json()).parameter;
    const param = (name: string) => params.find((x: any) => x.name === name)?.valueString;
    const key = param("linkId"),
      find = param("find"),
      replace = param("replace");
    if (!fields.some((f) => isText(f) && f.linkId === key) || !find || typeof replace !== "string")
      return outcome(422, "Choose a text field and quote the original passage.");
    const t = this.doc.getText(key),
      start = t.toString().indexOf(find);
    if (param("revision") !== String(this.rev) || start < 0 || t.toString().lastIndexOf(find) !== start)
      return outcome(409, "The draft changed or the quoted passage is ambiguous. Read the latest draft.");
    this.doc.transact(() => {
      t.delete(start, find.length);
      t.insert(start, replace);
    });
    await this.commit({
      patch: key,
      cursor: {
        anchor: Y.createRelativePositionFromTypeIndex(t, start),
        head: Y.createRelativePositionFromTypeIndex(t, start + replace.length),
      },
    });
    return Response.json(this.draft);
  }
}
function outcome(status: number, diagnostics: string) {
  return Response.json(
    {
      resourceType: "OperationOutcome",
      issue: [{ severity: "error", code: status === 409 ? "conflict" : "invalid", diagnostics }],
    },
    { status },
  );
}
const rooms = new Map<string, Promise<Room>>();
function open(id: string) {
  if (!rooms.has(id))
    rooms.set(
      id,
      new Room(id).init().catch((e) => {
        rooms.delete(id);
        throw e;
      }),
    );
  return rooms.get(id)!;
}
const server = Bun.serve<Socket["data"]>({
  hostname: "127.0.0.1",
  port: Number(process.env.PORT || 8797),
  maxRequestBodySize: 100000,
  async fetch(req, s) {
    const url = new URL(req.url),
      path = url.pathname;
    if (req.headers.get("origin") && new URL(req.headers.get("origin")!).host !== req.headers.get("host"))
      return new Response("Origin mismatch", { status: 403 });
    if (path === "/") return new Response(null, { status: 302, headers: { Location: "/p/imaging" } });
    if (path === "/app.js")
      return new Response(js, { headers: { "Content-Type": "text/javascript", "Cache-Control": "no-store" } });
    if (path === "/logo.svg") return new Response(Bun.file(root + "/../../src/logo.svg"));
    if (path === "/font.woff2")
      return new Response(
        Bun.file(root + "/../../node_modules/@fontsource-variable/inter/files/inter-latin-wght-normal.woff2"),
      );
    if (path === "/style.css") return new Response(Bun.file(root + "/style.css"));
    if (path === "/design")
      return new Response(Bun.file(root + "/../../docs/questionnaire-page-spike.md"), {
        headers: { "Content-Type": "text/plain; charset=utf-8" },
      });
    if (path === "/fhir/Questionnaire/ig-proposal") return Response.json(questionnaire);
    const m = path.match(/^\/(p|live|fhir\/QuestionnaireResponse)\/([a-z0-9-]{1,52})(\/\$edit-draft)?$/);
    if (!m) return new Response("Unknown page", { status: 404 });
    if (m[1] === "p") return new Response(Bun.file(root + "/index.html"), { headers: { "Cache-Control": "no-store" } });
    const room = await open(m[2]);
    if (m[1] === "live")
      return s.upgrade(req, { data: { room } }) ? undefined : new Response("WebSocket required", { status: 400 });
    if (req.method === "GET")
      return room.run(async () =>
        Response.json(m[3] ? room.draft : room.published, { headers: { "Cache-Control": "no-store" } }),
      );
    if (req.method === "POST" && m[3] && req.headers.get("Content-Type")?.startsWith("application/fhir+json"))
      return room.run(() => room.patch(req)).catch(() => outcome(400, "Cannot apply edit."));
    return new Response("Unsupported", { status: 405 });
  },
  websocket: {
    maxPayloadLength: 1024 * 1024,
    open(ws) {
      const r = ws.data.room;
      void r.run(async () => {
        if (ws.readyState !== 1) return;
        ws.data.name = names.find((n) => ![...r.peers].some((x) => x.data.name === n)) ?? "Guest " + (r.peers.size + 1);
        ws.send(JSON.stringify({ ...r.snapshot(), type: "welcome", name: ws.data.name }));
        for (const peer of r.peers) if (peer.data.presence) ws.send(peer.data.presence);
        r.peers.add(ws);
      });
    },
    message(ws, raw) {
      const r = ws.data.room;
      const m = JSON.parse(String(raw));
      if (m.type === "presence") {
        ws.data.client = m.client;
        ws.data.presence = String(raw);
        r.send(m, ws);
      } else
        void r
          .run(() => r.change(ws, m))
          .catch((e) => ws.send(JSON.stringify({ type: "error", message: e.message, key: m.ack })));
    },
    close(ws) {
      const r = ws.data.room;
      r.peers.delete(ws);
      r.send({ type: "left", client: ws.data.client });
    },
  },
});
console.log("Questionnaire page on " + server.url);
