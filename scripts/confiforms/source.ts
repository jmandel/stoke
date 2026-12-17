import { DomUtils, parseDocument } from "htmlparser2";
import type { Element } from "domhandler";
import { decodeHTML } from "entities";
import { createHash } from "node:crypto";

export type Page = { id: string; space: string; title: string; version: number; xml: string };
export type Params = Record<string, string>;
export type Macro = {
  name: string; ordinal: number; params: Params;
  start: number; end: number; id?: string;
  target?: [string, string];
};
export type Form = {
  page: Page; root: Macro; name: string; fields: Params[]; rules: Params[]; actions: Params[];
};
export type Control = { page: Page; root: Macro; columns: Params[]; edits: Params[] };
export type PageForms = { page: Page; forms: Form[]; controls: Control[]; loose: Macro[] };
export const hash = (input: unknown) => createHash("sha256").update(JSON.stringify(input)).digest("hex").slice(0,32);
export const key = (page: string, form: string) => JSON.stringify([page,form]);
export const collectionId = (page: string, form: string) => "cf-form-" + hash([page,form]);
const text = (n: Element) => decodeHTML(DomUtils.textContent(n)).trim();
const name = (e: Element) => e.attribs["ac:name"] ?? "";

// Page indexes can lose nested definitions. Walk the actual XML and use direct
// parameters only. Positions are UTF-16 offsets into the archived page version.
export function parsePage(page: Page): PageForms {
  const doc = parseDocument(page.xml, {xmlMode:true, withStartIndices:true, withEndIndices:true, decodeEntities:false});
  const forms: Form[] = [], controls: Control[] = [], loose: Macro[] = [];
  const all = DomUtils.findAll(e => ["ac:structured-macro","ac:macro"].includes(e.name)
    && name(e).startsWith("confiform"),doc.children);
  const roots = new Map<Element,Form|Control>();
  for (const [ordinal,e] of all.entries()) {
    const root: Macro = {name:name(e), ordinal, params:Object.create(null), start:e.startIndex!, end:e.endIndex!+1,
      ...(e.attribs["ac:macro-id"] && {id:e.attribs["ac:macro-id"]})};
    for (const p of DomUtils.findAll(n=>n.name==="ac:parameter" && n.parent===e,e.children)) {
      const k = name(p);
      if (Object.hasOwn(root.params,k)) throw Error("Repeated parameter on "+page.id+" #"+ordinal);
      root.params[k]=text(p);
      if (k==="pageTitle") {
        const link=DomUtils.findOne(n=>n.name==="ri:page",p.children);
        if (link) root.target=[decodeHTML(link.attribs["ri:space-key"] || page.space),decodeHTML(link.attribs["ri:content-title"]||"")];
        else if(root.params[k]) root.target=[page.space,root.params[k]];
      }
    }
    if (root.name==="confiform") {
      const f:Form={page,root,name:root.params.formName,fields:[],rules:[],actions:[]};
      forms.push(f); roots.set(e,f);
    } else if (["confiform-entry-register","confiform-list","confiform-table"].includes(root.name)) {
      const view:Control={page,root,columns:[],edits:[]};
      controls.push(view); roots.set(e,view);
    } else {
      let ancestor=e.parent;
      while (ancestor && !roots.has(ancestor as Element)) ancestor=ancestor.parent;
      const parent=roots.get(ancestor as Element);
      const args=root.params;
      if (parent && "fields" in parent && root.name==="confiform-field-definition") parent.fields.push(args);
      else if (parent && "fields" in parent && root.name==="confiform-field-definition-rules") parent.rules.push(args);
      else if (parent && "fields" in parent && root.name==="confiform-ifttt") parent.actions.push(args);
      else if (parent && "columns" in parent && root.name==="confiform-field") parent.columns.push(args);
      else if (parent && "columns" in parent && root.name==="confiform-entry-edit") parent.edits.push(args);
      else loose.push(root);
    }
  }
  return {page,forms,controls,loose};
}

export function family(f: Form) {
  if (f.fields.some(v=>v.type==="checkbox_group" && /\bQ[0-5]\b/i.test(v.fieldLabel))) return "quarter attendance";
  if (/attend/i.test(f.name)) return "other attendance";
  if (f.name==="sessions") return "session proposals";
  if (/^(gconnect|PEWconnect)/.test(f.name) && f.fields.some(v=>v.fieldName==="email")) return "track registration";
  if (["reviewer","submitter"].includes(f.name)) return "access requests";
  if (["adduser","removeuser","FASTListserv","MemberInterestForm"].includes(f.name)) return "mailing lists and interests";
  if (f.name==="WGMTopicsForm") return "agenda proposals";
  if (f.fields.some(x=>x.fieldName==="discussiontopic")) return "discussion registration";
  if (f.name==="STUExtensionRequest" || f.fields.some(v=>/publication name/i.test(v.fieldLabel))) return "publication and extension";
  return "specialized";
}

export function indexPages(pages: PageForms[]) {
  const titles=new Map<string,string[]>(), byKey=new Map<string,Form>();
  for (const {page,forms} of pages) {
    const t=key(page.space,page.title);
    titles.set(t,[...(titles.get(t)??[]),page.id]);
    for (const f of forms) {
      const k=key(page.id,f.name);
      if (!f.name || byKey.has(k)) throw Error("Missing or duplicate definition on "+page.id);
      byKey.set(k,f);
    }
  }
  return {byKey, resolve(c:Control) {
    const {root,page}=c;
    const ids=root.target ? titles.get(key(...root.target)) : [page.id];
    // A broken explicit cross-page reference must never select a local namesake.
    if (!root.params.formName || ids?.length!==1) return;
    return byKey.get(key(ids[0],root.params.formName));
  }};
}
