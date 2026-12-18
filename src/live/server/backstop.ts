// The backstop reader (docs/realtime-design.md, "Backstop reader"): writes that bypassed the proxy
// (admin and seed scripts, token records written by the server itself) still become events.
//
// One poll of the server-wide `_history?_since=` every POLL_MS (type-level history also has the
// deletes, which Provenance can't show: the proxy deletes a resource's Provenance with it). Each
// version is identified as Type/id/version. The proxy's post-commit hook marks what it emits
// (`seen`) before doing anything else, so a version is emitted once. A version the backstop finds
// that is not marked waits one more poll (the proxy may still be emitting it), then is emitted with
// the actor from its Provenance when there is one ("server" otherwise).
import type { Actor } from "./bus";

const POLL_MS = 4_000;
const OVERLAP_MS = 5_000;
const SEEN_MS = 20 * 60_000;
/** Never events: the audit trail, listener state, images (immutable bytes) and the server's own token bookkeeping. */
export const SILENT_TYPES = new Set(["Binary", "Provenance", "Subscription", "AuditEvent", "Device", "SearchParameter", "StructureDefinition", "CodeSystem", "ValueSet"]);

export interface Found { type: string; id: string; version: string; method: "POST" | "PUT" | "DELETE"; resource?: any }

/** Writes that bypassed the proxy, at first sight (any type, Provenance and the other silent ones too), for the read cache. */
export type ExternalWrites = (writes: Found[]) => void | Promise<void>;

export function backstop(upstream: string, emit: (f: Found, actor: Actor) => Promise<void>, external?: ExternalWrites) {
  const seen = new Map<string, number>();
  const pending = new Map<string, Found>();
  const told = new Map<string, number>();
  let cursor = Date.now();
  let timer: ReturnType<typeof setInterval> | undefined;
  let busy = false;
  let retired = !upstream;

  const mark = (key: string) => seen.set(key, Date.now());
  const read = async (path: string) => {
    const r = await fetch(path.startsWith("http") ? path : `${upstream}/${path}`, { headers: { accept: "application/fhir+json", "cache-control": "no-cache" } });
    return r.ok ? r.json() : undefined;
  };

  /** Who wrote a version, from its Provenance (the author agent; a Device agent is the agent it acted through). */
  function actorFrom(p: any): Actor {
    const author = p?.agent?.find((a: any) => a.type?.coding?.some((c: any) => c.code === "author"));
    const device = p?.agent?.find((a: any) => a.who?.reference?.startsWith("Device/"));
    const method = author?.extension?.find((e: any) => /auth-method$/.test(e.url))?.valueCoding?.code;
    return author
      ? { practitioner: author.who?.reference?.replace("Practitioner/", ""), method: method ?? "picked", ...(device ? { via: { device: device.who.reference.slice(7), label: device.who.display ?? "" } } : {}) }
      : { method: "server" };
  }
  /** Actors of versions seen in Provenance (Type/id/version), kept until the version is emitted or SEEN_MS passes. */
  const actors = new Map<string, { actor: Actor; at: number }>();
  function noteTargets(p: any) {
    const actor = actorFrom(p);
    for (const t of p?.target || []) {
      const m = /([A-Za-z]+)\/([^/]+)\/_history\/([^/]+)$/.exec(t.reference ?? "");
      const key = m && `${m[1]}/${m[2]}/${m[3]}`;
      if (key && !actors.has(key)) actors.set(key, { actor, at: Date.now() });
    }
  }
  /**
   * The actors of versions due for emission: from the Provenance already read in this poll's history
   * (a script writes one per transaction, in the same window), else looked up 50 versions a search
   * (a bulk import used to cost one search per version: 116,000 during a 144,000-resource mirror).
   */
  async function actorsOf(due: Found[]) {
    const want = due.filter((f) => f.method !== "DELETE" && !actors.has(`${f.type}/${f.id}/${f.version}`));
    for (let i = 0; i < want.length; i += 50) {
      const refs = want.slice(i, i + 50).map((f) => `${f.type}/${f.id}/_history/${f.version}`);
      const b = await read(`Provenance?target=${refs.join(",")}&_count=200`).catch(() => undefined);
      for (const e of b?.entry || []) noteTargets(e.resource);
    }
    return (f: Found): Actor => {
      const key = `${f.type}/${f.id}/${f.version}`, a = actors.get(key)?.actor;
      actors.delete(key);
      return f.method === "DELETE" ? { method: "server" } : a ?? { method: "server" };
    };
  }

  async function poll() {
    if (busy || retired) return;
    busy = true;
    const started = Date.now();
    try {
      const found: Found[] = [];
      const fresh: Found[] = [];
      let b = await read(`_history?_since=${encodeURIComponent(new Date(cursor - OVERLAP_MS).toISOString())}&_count=500`);
      for (let pages = 0; b && pages < 20; pages++) {
        for (const e of b.entry || []) {
          const m = /^([A-Za-z]+)\/([^/]+)\/_history\/([^/]+)$/.exec(e.response?.location?.replace(/^.*?\/fhir\//, "") ?? e.request?.url ?? "");
          // A version the proxy did not write: the read cache hears of it at once (any type).
          if (m && external && !seen.has(`${m[1]}/${m[2]}/${m[3]}`) && !told.has(`${m[1]}/${m[2]}/${m[3]}`)) { told.set(`${m[1]}/${m[2]}/${m[3]}`, Date.now()); fresh.push({ type: m[1], id: m[2], version: m[3], method: e.request.method, resource: e.resource }); }
          if (m?.[1] === "Provenance" && e.resource) noteTargets(e.resource);
          if (!m || SILENT_TYPES.has(m[1])) continue;
          found.push({ type: m[1], id: m[2], version: m[3], method: e.request.method, resource: e.resource });
        }
        const next = b.link?.find((l: any) => l.relation === "next")?.url;
        b = next ? await read(next.replace(/^.*?\/fhir\/?/, "")) : undefined;
      }
      if (fresh.length) await external!(fresh.reverse());
      // Oldest first, so a create comes before its update.
      found.reverse();
      const due: Found[] = [];
      for (const f of found) {
        const key = `${f.type}/${f.id}/${f.version}`;
        if (seen.has(key)) { pending.delete(key); continue; }
        if (pending.has(key)) { pending.delete(key); due.push(f); mark(key); }
        else pending.set(key, f);
      }
      const actor = await actorsOf(due);
      for (const f of due) await emit(f, actor(f)).catch((e) => console.error("live: backstop emit failed:", e?.message));
      cursor = started;
      const old = Date.now() - SEEN_MS;
      for (const [k, t] of seen) if (t < old) seen.delete(k);
      for (const [k, t] of told) if (t < old) told.delete(k);
      for (const [k, a] of actors) if (a.at < old || seen.has(k)) actors.delete(k);
    } catch (e) {
      console.error("live: backstop poll failed:", (e as Error)?.message);
    } finally { busy = false; }
  }

  return {
    /** The proxy emitted (or is emitting) this version. */
    mark: (type: string, id: string, version: string) => { if (!retired) mark(`${type}/${id}/${version}`); },
    start() { if (!retired) timer ??= setInterval(poll, POLL_MS); },
    stop() { if (timer) clearInterval(timer); timer = undefined; },
    /** Permanently retire the polling backstop (used on native PG where LISTEN/NOTIFY replaces polling). */
    retire() { retired = true; if (timer) clearInterval(timer); timer = undefined; },
    poll,
  };
}
