// What the proxy derives from a page's Markdown on every write (docs/page-blocks.md, "What is
// stored"): page properties (page-property), action items (action-item), resolved references
// (issue-link with type transcludes, links to or names; `link-target` searches them) and mentions
// (page-mention). The Markdown stays the only source: each write recomputes all four from it and
// replaces what was there.
//
// `stampPage` is pure (the import uses it with what it already has); `pageStamper` wraps it for the
// proxy, reading templates, pages, forms and accounts through the caller's `read`.
import { EXT, workspaceAccounts } from "../model";
import { scanAll } from "../scan";
import { CS_WIKI, EXT_PAGE } from "../wiki/model";
import { propSchema, readProps, withProps, type PropDef } from "./properties";
import { actionExtension, actionItems, actionsOf, assignIds, EXT_ACTION } from "./checklist";
import { EXT_MENTION, embedsOf, mentionsOf, namedInEmbed, pageLinkExtension, pageLinksOf, pageLinksStored, storedTarget, transclusionsOf, type PageLink } from "./model";

const sectionMd = (s: any) => (s?.extension || []).find((e: any) => e.url === EXT_PAGE.markdown)?.valueMarkdown ?? "";
const isProps = (s: any) => (s?.code?.coding || []).some((c: any) => c.system === CS_WIKI && c.code === "properties");
/** The page's whole Markdown (sections joined, sub-sections included), for finding references. */
export function compositionMarkdown(c: any): string {
  const walk = (xs: any[] = []): string[] => xs.flatMap((s) => [s.title ? `## ${s.title}` : "", sectionMd(s), ...walk(s.section)]);
  return walk(c?.section).filter(Boolean).join("\n\n");
}
/** The Properties section's Markdown of a Composition. */
export const propsMarkdownOf = (c: any) => sectionMd((c?.section || []).find(isProps));
/** The template a page was made from: Composition/<id>/_history/<n> -> id. */
export const templateIdOf = (c: any) => /^Composition\/([^/]+)\//.exec((c?.extension || []).find((e: any) => e.url === EXT_PAGE.fromTemplate)?.valueUri ?? "")?.[1];
export const isTemplate = (c: any) => (c?.type?.coding || []).some((x: any) => x.system === CS_WIKI && x.code === "wiki-template");

export interface StampInput {
  /** The properties its template declares (none: each line's own hint, else text). */
  schema?: PropDef[];
  /** The version before this write (its stored action items keep their ids). */
  prev?: any;
  newId?: (item: { text: string }) => string;
  person: (handle: string) => string | undefined;
  /** References and names, resolved: [type, text as written, target reference]. */
  links: PageLink[];
}

/** The Composition with its page-property, action-item, issue-link (references) and page-mention extensions recomputed. */
export function stampPage(c: any, x: StampInput): any {
  const md = compositionMarkdown(c);
  const props = isTemplate(c) ? [] : readProps(propsMarkdownOf(c), x.schema, { person: x.person }).values;
  let out = withProps(c, props);
  const mentioned = [...new Set(mentionsOf(md).map(x.person).filter(Boolean))] as string[];
  const items = isTemplate(c) ? [] : assignIds(actionItems(md, x.person), actionsOf(x.prev), x.newId);
  const extension = [
    ...(out.extension || []).filter((e: any) => e.url !== EXT.link && e.url !== EXT_MENTION && e.url !== EXT_ACTION),
    ...items.map(actionExtension),
    ...x.links.map((l) => pageLinkExtension(EXT.link, l)),
    ...mentioned.map((id) => ({ url: EXT_MENTION, valueReference: { reference: `Practitioner/${id}` } })),
  ];
  const { extension: _e, ...rest } = out;
  out = extension.length ? { ...rest, extension } : rest;
  return out;
}

/** Everything a page refers to by name or title, to resolve before stamping. */
export function referencesOf(c: any): { type: "transcludes" | "links to" | "names"; text: string; page?: string; kind?: "template" | "form" }[] {
  const md = compositionMarkdown(c);
  const out: ReturnType<typeof referencesOf> = [];
  const seen = new Set<string>();
  const add = (r: ReturnType<typeof referencesOf>[number]) => { const k = `${r.type}|${r.kind ?? ""}|${r.text.toLowerCase()}`; if (!seen.has(k)) { seen.add(k); out.push(r); } };
  for (const t of transclusionsOf(md)) add({ type: "transcludes", text: t.ref, page: t.page });
  for (const l of pageLinksOf(md)) add({ type: "links to", text: l.ref, page: l.page });
  for (const e of embedsOf(md)) for (const n of namedInEmbed(e)) add({ type: "names", text: n.name, kind: n.kind });
  return out;
}

type Read = (path: string) => Promise<any>;
const enc = encodeURIComponent;

/**
 * The proxy's stamper: reads the template, the pages, forms and accounts a page names (through
 * `read`, with a short cache of accounts) and returns the stamped Composition.
 */
export function accountHandles(accounts: {id:string;name:string;login?:string}[]) {
  const by = new Map<string,string>();
  for (const account of accounts) {
    if (account.name) by.set(account.name.toLowerCase(),account.id);
    if (account.login) by.set(account.login.toLowerCase(),account.id);
  }
  // Explicit resource ids always win over somebody else's display name.
  for (const account of accounts) by.set(account.id.toLowerCase(),account.id);
  return (h:string) => by.get(h.trim().replace(/^@/, "").toLowerCase());
}

export function pageStamper(read: Read, directory?: () => Promise<ReturnType<typeof accountHandles>>) {
  let people: Promise<ReturnType<typeof accountHandles>> | undefined;
  // The proxy shares its write-invalidated directory. Standalone migrations
  // read all pages once. A failed lookup must not erase assignments on save.
  function personFn() {
    if (directory) return directory();
    return people ??= scanAll("Practitioner?_elements=active,id,name,extension,meta&_count=1000",read)
      .then(rows=>accountHandles(workspaceAccounts(rows)))
      .catch(error=>{people=undefined;throw error});
  }
  async function schemaFor(c: any): Promise<PropDef[] | undefined> {
    const id = templateIdOf(c);
    if (!id) return undefined;
    const t = await read(`Composition/${id}`);
    return t ? propSchema(propsMarkdownOf(t)) : undefined;
  }
  /** Resolve titles and names; preserve existing resolved targets on `prev` when the reference text is unchanged. */
  async function linksFor(c: any, prev?: any): Promise<PageLink[]> {
    const refs = referencesOf(c);
    if (!refs.length) return [];
    const prevLinks = prev ? pageLinksStored(prev, EXT.link) : [];
    const kept = new Map<string, PageLink>();
    const unresolved: typeof refs = [];
    for (const r of refs) {
      const existing = storedTarget(prevLinks, r.type, r.text);
      if (existing) {
        kept.set(`${r.type}|${r.text}`, { type: r.type, target: existing, text: r.text });
      } else {
        unresolved.push(r);
      }
    }
    const space = c.subject?.reference;
    const titles = [...new Set(unresolved.filter((r) => r.page).map((r) => r.page!))];
    const tplNames = [...new Set(unresolved.filter((r) => r.kind === "template").map((r) => r.text))];
    const formNames = [...new Set(unresolved.filter((r) => r.kind === "form").map((r) => r.text))];
    const search = async (path: string) => ((await read(path))?.entry || []).map((e: any) => e.resource);
    const [pages, tpls, forms] = await Promise.all([
      titles.length ? search(`Composition?title:exact=${titles.map((t) => enc(t).replace(/%2C/g, "%5C,")).join(",")}&status=final,amended&_elements=id,title,subject,type,extension&_count=200`) : [],
      tplNames.length ? search(`Composition?type=${enc(`${CS_WIKI}|wiki-template`)}&title:exact=${tplNames.map((t) => enc(t).replace(/%2C/g, "%5C,")).join(",")}&_elements=id,title,subject,extension&_count=200`) : [],
      formNames.length ? search(`Questionnaire?title:exact=${formNames.map((t) => enc(t).replace(/%2C/g, "%5C,")).join(",")}&_elements=id,url,title,useContext&_count=200`) : [],
    ]);
    const notDraft = (x: any) => !(x.extension || []).some((e: any) => e.url === EXT_PAGE.draftOf);
    const pick = (xs: any[], title: string, inSpace: (x: any) => boolean) => {
      const same = xs.filter((x) => notDraft(x) && (x.title ?? "").toLowerCase() === title.toLowerCase());
      return same.find(inSpace) ?? same[0];
    };
    const out: PageLink[] = [];
    for (const r of refs) {
      const priorHit = kept.get(`${r.type}|${r.text}`);
      if (priorHit) {
        out.push(priorHit);
        continue;
      }
      let hit: any;
      if (r.page) hit = pick(pages, r.page, (x) => x.subject?.reference === space);
      else if (r.kind === "template") hit = pick(tpls, r.text, (x) => x.subject?.reference === space);
      else if (r.kind === "form") hit = pick(forms, r.text, (x) => (x.useContext || []).some((u: any) => u.valueReference?.reference === space));
      if (hit) out.push({ type: r.type, target: `${r.kind === "form" ? "Questionnaire" : "Composition"}/${hit.id}`, text: r.text });
    }
    return out;
  }
  /** `prev`: the stored version this write replaces (for a new draft, its page), so action items and links keep their ids. */
  return async function stamp(c: any, prev?: any): Promise<any> {
    const [schema, person, links] = await Promise.all([schemaFor(c), personFn(), linksFor(c, prev)]);
    return stampPage(c, { schema, person, links, prev });
  };
}
