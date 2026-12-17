import * as Y from "yjs";
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate, removeAwarenessStates } from "y-protocols/awareness";
import { fields, readValues, type Values } from "./model";
export const id = location.pathname.split("/").pop()!;
export const endpoint = "/fhir/QuestionnaireResponse/" + id;
const encode = (u: Uint8Array) => btoa(Array.from(u, (c) => String.fromCharCode(c)).join(""));
const bytes = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const colors = ["#7147bc", "#067d77", "#ba4c17", "#2064ba", "#b62666", "#594b26"];
const doc = new Y.Doc(),
  awareness = new Awareness(doc);
// Show the server-applied passage as a transient selection on every connected client.
const agent = new Awareness(new Y.Doc());
agent.setLocalState(null);
let erase: ReturnType<typeof setTimeout>;
agent.on("update", () => applyAwarenessUpdate(awareness, encodeAwarenessUpdate(agent, [agent.clientID]), "network"));
export type User = { name: string; color: string };
export const session = {
  doc,
  awareness,
  rev: 0,
  typed: {} as Values,
  published: null as any,
  draft: null as any,
  connected: false,
  error: "",
  notice: "",
  conflict: null as null | { key: string; value: string },
  pending: new Map<number, any>(),
  get dirty() {
    return this.pending.size > 0 || !!queue.length;
  },
  get values() {
    return readValues(doc, this.typed);
  },
  get user(): User {
    return awareness.getLocalState()?.user;
  },
  get peers() {
    return [...awareness.getStates()]
      .filter(([k, v]) => k !== doc.clientID && v.user)
      .map(([k, v]) => ({ id: k, user: v.user as User, key: v.key as string }));
  },
  focus(key: string) {
    const s = awareness.getLocalState();
    if (s?.key !== key) awareness.setLocalState({ ...s, cursor: null, key });
  },
  rename(name: string) {
    const index = ["Sam", "Alex", "Nora", "Theo", "Kit", "Ari"].indexOf(name);
    awareness.setLocalStateField("user", { name, color: colors[index < 0 ? doc.clientID % colors.length : index] });
  },
  change(key: string, old: string, value: string) {
    send({ type: "typed", key, old, value });
  },
  publish(rev: number) {
    send({ type: "publish", rev });
  },
  notify(message: string) {
    session.notice = message;
    clearTimeout(hide);
    hide = setTimeout(() => {
      session.notice = "";
      refresh();
    }, 3800);
    refresh();
  },
};
let listener = () => {},
  version = 0;
export function subscribe(cb: () => void) {
  listener = cb;
  return () => {
    listener = () => {};
  };
}
export const snapshot = () => version;
export function refresh() {
  version++;
  listener();
}
let socket: WebSocket,
  serial = 0,
  hide: ReturnType<typeof setTimeout>;
let queue: Uint8Array[] = [];
function send(m: any) {
  const msg = { ...m, ack: ++serial };
  session.pending.set(serial, msg);
  if (session.connected) socket.send(JSON.stringify(msg));
  refresh();
}
function flush() {
  if (queue.length) {
    send({ type: "state", state: encode(Y.mergeUpdates(queue)) });
    queue = [];
  }
}
doc.on("update", (u: Uint8Array, origin: any) => {
  if (origin === "network") return;
  if (!queue.length) setTimeout(flush, 60);
  queue.push(u);
  refresh();
});
function presence() {
  if (session.connected)
    socket.send(
      JSON.stringify({
        type: "presence",
        client: doc.clientID,
        data: encode(encodeAwarenessUpdate(awareness, [doc.clientID])),
      }),
    );
}
awareness.on("update", (_: unknown, origin: unknown) => {
  if (origin === "local") presence();
  refresh();
});
window.addEventListener("beforeunload", (e) => {
  if (session.dirty) {
    flush();
    e.preventDefault();
    e.returnValue = true;
  }
});
export function connect() {
  socket = new WebSocket((location.protocol === "https:" ? "wss://" : "ws://") + location.host + "/live/" + id);
  socket.onclose = () => {
    session.connected = false;
    for (const [k, m] of session.pending)
      if (m.type === "publish") {
        session.pending.delete(k);
        session.error = "Connection lost during publication. Check the published version before retrying.";
      }
    removeAwarenessStates(
      awareness,
      session.peers.map((p) => p.id),
      "network",
    );
    refresh();
    setTimeout(connect, 1100);
  };
  socket.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.type === "welcome") {
      if (!session.user) session.rename(m.name);
      session.connected = true;
      awareness.setLocalState(awareness.getLocalState());
      for (const msg of session.pending.values()) socket.send(JSON.stringify(msg));
      // Continue with the saved state, merging any local text produced while offline.
    }
    switch (m.type) {
      case "welcome":
      case "state":
        session.typed = m.typed;
        session.published = m.published;
        session.draft = m.draft;
        session.rev = m.rev;
        Y.applyUpdate(doc, bytes(m.state), "network");
        if (m.promoted) session.notify("Published this version");
        if (m.patch) {
          clearTimeout(erase);
          agent.setLocalState({ user: { name: "Agent", color: "#a04010" }, key: m.patch, cursor: m.cursor });
          erase = setTimeout(() => agent.setLocalState(null), 4000);
          session.notify("Agent edited " + fields.find((f) => f.linkId === m.patch)?.text);
        }
        break;
      case "presence":
        applyAwarenessUpdate(awareness, bytes(m.data), "network");
        break;
      case "left":
        if (m.client) removeAwarenessStates(awareness, [m.client], "network");
        break;
      case "conflict":
        session.conflict = m;
        break;
      case "error":
        session.error = m.message;
        session.pending.delete(m.key);
        break;
      case "ack":
        session.pending.delete(m.key);
        break;
    }
    refresh();
  };
}
