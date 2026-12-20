// Resolving a whole page's blocks (docs/page-blocks.md): every live list and every transclusion,
// batched so a page costs a fixed few searches however many blocks it has. Shared by the page
// renderer (src/blocks/PageBody.tsx) and the proxy's Composition/<id>/$render.
import { CS_WIKI, compositionToPage } from "../wiki/model";
import { EXT } from "../model";
import { MAX_EMBEDS, MAX_TRANSCLUSIONS, pageLinksStored, sectionText, splitBlocks, storedTarget, type Embed, type Transclusion } from "./model";
import { mapLimit, resolveEmbed, type IO, type ResolveCtx, type Result } from "./resolve";

export interface Transcluded {
  ref: string;
  /** The page it resolved to (Composition/<id>), its title and the section's Markdown. */
  target?: string; title?: string; href?: string; markdown?: string;
  /** Why it could not be shown ("No page …", "No section …"). */
  missing?: string;
}

const enc = encodeURIComponent;
const notDraft = (c: any) => !(c.extension || []).some((e: any) => e.url?.endsWith("/draft-of"));

/**
 * Resolve transclusions: by the id the page stored for each reference (so a renamed page still
 * resolves), else by title (the page's own space first). Two searches at most, whatever the count.
 * Transcluded text is the source's published Markdown; transclusions inside it are not followed.
 */
export async function resolveTransclusions(ts: Transclusion[], pageRaw: any, io: IO): Promise<Transcluded[]> {
  const list = ts.slice(0, MAX_TRANSCLUSIONS);
  if (!list.length) return [];
  const links = pageLinksStored(pageRaw, EXT.link);
  const byId = new Map<string, string>();
  for (const t of list) { const s = storedTarget(links, "transcludes", t.ref); if (s?.startsWith("Composition/")) byId.set(t.ref, s.slice(12)); }
  const titles = [...new Set(list.filter((t) => !byId.has(t.ref)).map((t) => t.page))];
  const ids = [...new Set(byId.values())];
  const get = async (path: string) => ((await io.get(path))?.entry || []).map((e: any) => e.resource).filter(notDraft);
  const [byIds, byTitles] = await Promise.all([
    ids.length ? get(`Composition?_id=${ids.join(",")}&_count=${ids.length}`) : [],
    titles.length ? get(`Composition?title:exact=${titles.map((t) => enc(t).replace(/%2C/g, "%5C,")).join(",")}&type=${enc(`${CS_WIKI}|wiki-page`)},${enc(`${CS_WIKI}|wiki-template`)}&status=final,amended&_count=50`) : [],
  ]);
  const space = pageRaw?.subject?.reference;
  return list.map((t) => {
    const id = byId.get(t.ref);
    const c = id ? byIds.find((x: any) => x.id === id) : (() => { const same = byTitles.filter((x: any) => (x.title ?? "").toLowerCase() === t.page.toLowerCase()); return same.find((x: any) => x.subject?.reference === space) ?? same[0]; })();
    if (!c) return { ref: t.ref, missing: `No page “${t.page}”` };
    if (c.id === pageRaw?.id || c.id === pageRaw?.id?.replace(/-draft$/, "")) return { ref: t.ref, missing: "A page cannot show itself" };
    const p = compositionToPage(c);
    const md = sectionText(p.sections, t.section);
    const home = (c.category || []).some((cc: any) => cc.coding?.some((x: any) => x.code === "home"));
    const out: Transcluded = { ref: t.ref, target: `Composition/${c.id}`, title: p.title, href: home ? undefined : `/pages/${c.id}` };
    if (md == null) return { ...out, missing: `No section “${t.section}” on ${p.title}` };
    return { ...out, markdown: md };
  });
}

export interface Rendered {
  embeds: { embed: Embed; result: Result }[];
  transclusions: Transcluded[];
  /** Lists past MAX_EMBEDS are not run. */
  skipped: number;
}

/** Every block of a page's Markdown, resolved as `ctx` (the viewer) would see it. */
export async function renderBlocks(md: string, pageRaw: any, ctx: ResolveCtx, io: IO): Promise<Rendered> {
  const blocks = splitBlocks(md);
  const embeds = blocks.flatMap((b) => (b.type === "embed" ? [b.embed] : []));
  const ts = blocks.flatMap((b) => (b.type === "transclude" ? [b.t] : []));
  const [results, transclusions] = await Promise.all([
    mapLimit(embeds.slice(0, MAX_EMBEDS), 3, (e) => resolveEmbed(e, ctx, io)),
    resolveTransclusions(ts, pageRaw, io),
  ]);
  return { embeds: results.map((result, k) => ({ embed: embeds[k], result })), transclusions, skipped: Math.max(0, embeds.length - MAX_EMBEDS) };
}
