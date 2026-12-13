// What a committed change is about (topics.ts `Facts`): its kind, space, the resources it concerns,
// and the fields topics filter on, computed from the new version and the previous one. Lookups
// (a Task's space for a comment, a form's space for a response) go through `read` with a short cache.
import { CS_ISSUE_TYPE, CS_KIND, CS_STATE, SYS_SPACE_KEY, taskSpaceId } from "../../model";
import { spaceOf } from "../../forms/model";
import { CAT_EXT_GROUP, spaceKindOf } from "../../connectathon/model";
import { EXT_PAGE } from "../../wiki/model";
import { formRoleOf } from "../../connectathon/questionnaires";
import type { Facts, Kind } from "../topics";

type Read = (path: string) => Promise<any>;
const CACHE_MS = 30_000;

export function factsBuilder(read: Read) {
  const cache = new Map<string, { at: number; v: Promise<any> }>();
  const cached = (path: string) => {
    const c = cache.get(path);
    if (c && Date.now() - c.at < CACHE_MS) return c.v;
    // A lookup that failed or found nothing is not kept: a slow moment must not make a space "not exist" for 30 s.
    const v = read(path).catch(() => undefined).then((x) => { if (x === undefined && cache.get(path)?.v === v) cache.delete(path); return x; });
    cache.set(path, { at: Date.now(), v });
    if (cache.size > 2000) for (const k of [...cache.keys()].slice(0, 500)) cache.delete(k);
    return v;
  };
  const keyOf = (g: any) => g?.identifier?.find((i: any) => i.system === SYS_SPACE_KEY)?.value as string | undefined;
  const groupKey = async (id?: string) => (id ? keyOf(await cached(`Group/${id}`)) : undefined);
  const formOf = async (canonical?: string) => {
    if (!canonical) return;
    const [url, version] = canonical.split("|");
    const b = await cached(`Questionnaire?url=${encodeURIComponent(url)}${version ? `&version=${encodeURIComponent(version)}` : ""}&_count=50`);
    const qs = (b?.entry || []).map((e: any) => e.resource);
    return qs.sort((a: any, b: any) => (parseInt(b.version ?? "1") || 1) - (parseInt(a.version ?? "1") || 1))[0];
  };

  /** Space key, and for connectathon Groups the track/event ids and keys. */
  async function groupFacts(g: any, x: Facts) {
    if (!g) return;
    x.space ??= keyOf(g);
    const kind = spaceKindOf(g);
    if (kind === "track") {
      x.track = g.id; x.trackKey = keyOf(g);
      const ev = g.extension?.find((e: any) => e.url === CAT_EXT_GROUP.partOfEvent)?.valueReference?.reference?.replace("Group/", "");
      if (ev) { x.event = ev; x.eventKey = await groupKey(ev); }
    } else if (kind === "event") { x.event = g.id; x.eventKey = keyOf(g); }
  }

  /** Facts for one change. `r` is the new version (undefined for a delete), `prev` the version before. */
  async function build(type: string, id: string, version: string | undefined, action: Facts["action"], r: any, prev: any): Promise<Facts> {
    const cur = r ?? prev ?? {};
    const x: Facts = { type, id, version, action, kind: kindOf(type, cur), about: [] };
    try {
      switch (type) {
        case "Task": {
          x.space = await groupKey(taskSpaceId(cur));
          // Moved to another space: the space it left hears of it too (its live boards drop it).
          if (r && prev && taskSpaceId(prev) && taskSpaceId(prev) !== taskSpaceId(r)) x.prevSpace = await groupKey(taskSpaceId(prev));
          x.issueType = cur.code?.coding?.find((c: any) => c.system === CS_ISSUE_TYPE)?.code;
          x.assignee = cur.owner?.reference?.replace("Practitioner/", "");
          x.owner = x.assignee;
          x.column = columnOf(r);
          x.prevColumn = columnOf(prev);
          if (cur.partOf?.[0]?.reference) x.about.push(cur.partOf[0].reference);
          break;
        }
        case "DocumentReference":
        case "Communication": {
          // The upload is complete when the attachment points to its parent.
          // Use the same route on removal, with the previous resource above.
          const about: string | undefined = type === "DocumentReference"
            ? cur.context?.related?.[0]?.reference
            : cur.partOf?.[0]?.reference;
          if (type === "DocumentReference" && !/^(Task|Composition)\/[a-zA-Z0-9.-]+$/.test(about ?? "")) break;
          if (about) {
            x.about.push(about);
            const [t, tid] = about.split("/");
            if (t && tid) {
              const target = await cached(`${t}/${tid}`);
              if (target) {
                const sub = await build(t, tid, undefined, "update", target, undefined);
                x.space = sub.space; x.track = sub.track; x.trackKey = sub.trackKey; x.event = sub.event; x.eventKey = sub.eventKey;
                x.about.push(...sub.about);
              }
            }
          }
          if (type === "Communication") x.mentioned = (cur.recipient || []).map((p: any) => p.reference?.replace("Practitioner/", "")).filter(Boolean);
          break;
        }
        case "Basic": {
          const g = cur.subject?.reference?.startsWith("Group/") ? cur.subject.reference.slice(6) : undefined;
          if (g) { x.about.push(`Group/${g}`); x.space = await groupKey(g); }
          break;
        }
        case "Group": await groupFacts(cur, x); break;
        case "Composition": {
          // A wiki page (or its draft): in its space; a draft is also about its page.
          const subj = cur.subject?.reference as string | undefined;
          if (subj?.startsWith("Group/")) { x.about.push(subj); await groupFacts(await cached(subj), x); }
          const page = cur.extension?.find((e: any) => e.url === EXT_PAGE.draftOf)?.valueReference?.reference;
          if (page) x.about.push(page);
          break;
        }
        case "Questionnaire": {
          const g = spaceOf(cur);
          if (g) { x.about.push(`Group/${g}`); await groupFacts(await cached(`Group/${g}`), x); }
          x.form = cur.url; x.formVersion = cur.url && cur.version ? `${cur.url}|${cur.version}` : undefined;
          x.formRole = formRoleOf(cur);
          break;
        }
        case "QuestionnaireResponse": {
          const canonical = cur.questionnaire as string | undefined;
          x.form = canonical?.split("|")[0];
          x.formVersion = canonical?.includes("|") ? canonical : undefined;
          x.qrStatus = r?.status; x.prevQrStatus = prev?.status;
          const form = await formOf(canonical);
          if (form) { x.about.push(`Questionnaire/${form.id}`); x.formRole = formRoleOf(form); }
          const subj = cur.subject?.reference as string | undefined;
          if (subj) x.about.push(subj);
          if (subj?.startsWith("Group/")) await groupFacts(await cached(subj), x);
          const fg = form && spaceOf(form);
          if (!x.space && fg) await groupFacts(await cached(`Group/${fg}`), x);
          break;
        }
      }
    } catch (e) {
      console.error(`live: facts for ${type}/${id}:`, (e as Error)?.message);
    }
    if (prev && r) x.changed = changedFields(prev, r);
    x.about = [...new Set(x.about)];
    return x;
  }

  /** Forget cached lookups for a resource that just changed (a Group's key, a Task's space). */
  function invalidate(type: string, id: string) {
    cache.delete(`${type}/${id}`);
    if (type === "Questionnaire") for (const k of cache.keys()) if (k.startsWith("Questionnaire?")) cache.delete(k);
  }

  return { build, invalidate, groupKey, cached };
}

const columnOf = (t: any) => t?.businessStatus?.coding?.find((c: any) => c.system === CS_STATE)?.code ?? t?.businessStatus?.coding?.[0]?.code;

export function kindOf(type: string, r: any): Kind {
  switch (type) {
    case "Task": return "issue";
    case "Communication": return "comment";
    case "DocumentReference": return "attachment";
    case "Group": return "space";
    case "Questionnaire": return "form";
    case "QuestionnaireResponse": return "response";
    case "Practitioner": return "account";
    case "Composition": return "page";
    case "Basic": {
      const k = r?.code?.coding?.find((c: any) => c.system === CS_KIND)?.code;
      return k === "sprint" ? "sprint" : k === "filter" ? "filter" : "other";
    }
    default: return "other";
  }
}

/** Top-level elements that differ, with extensions named by the last part of their url. */
export function changedFields(a: any, b: any): string[] {
  const out = new Set<string>();
  const skip = new Set(["meta", "text", "id"]);
  for (const k of new Set([...Object.keys(a || {}), ...Object.keys(b || {})])) {
    if (skip.has(k)) continue;
    if (k === "extension") {
      const byUrl = (r: any) => {
        const m = new Map<string, string[]>();
        for (const e of r?.extension || []) m.set(e.url, [...(m.get(e.url) || []), JSON.stringify(e)]);
        return m;
      };
      const ea = byUrl(a), eb = byUrl(b);
      for (const u of new Set([...ea.keys(), ...eb.keys()])) {
        if (JSON.stringify(ea.get(u) ?? []) !== JSON.stringify(eb.get(u) ?? [])) out.add(`extension:${u.split("/").pop()}`);
      }
      continue;
    }
    if (JSON.stringify(a?.[k]) !== JSON.stringify(b?.[k])) out.add(k);
  }
  return [...out].sort();
}
