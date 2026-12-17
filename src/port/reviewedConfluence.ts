import { randomUUID } from "node:crypto";
import { stampPage, type StampInput } from "../blocks/stamp";
import { fhirSections, markdownToSections } from "../wiki/model";
import { translateJql, type JqlContext } from "./jql";

// The JQL translator normally converts errors into a preserved, untranslated
// query. A failed review check must still stop the import, even in a subquery.
export function reviewedJql(query: string, context: JqlContext, lookup: (handle: string) => string) {
  let failure: unknown;
  const result = translateJql(query, {
    ...context,
    user(handle) {
      try {
        return lookup(handle);
      } catch (error) {
        failure = error;
        throw error;
      }
    },
  });
  if (failure) throw failure;
  return result;
}

// Only structured user references can supply a person to the page stamper.
// A literal @login or @id in the same paragraph must remain plain text, even
// if it looks exactly like an emitted mention. Use temporary handles for the
// stamping pass and the canonical IDs for all stored content and stable hashes.
export function reviewedMentions() {
  const identities = new Map<string, string>();
  const handles = new Map<string, string>();
  const marked = new Map<string, string>();
  function handle(id: string) {
    if (!/^[a-zA-Z0-9.-]{1,64}$/.test(id)) throw Error("Invalid reviewed Practitioner ID");
    const existing = handles.get(id);
    if (existing) return existing;
    const token = "m" + randomUUID();
    handles.set(id, token);
    identities.set(token, id);
    return token;
  }
  const text = (s: string) => s.replace(/m[0-9a-f-]{36}/g, token => identities.get(token) ?? token);
  function markdown(id: string, source: string) {
    const plain = text(source);
    if (plain !== source) marked.set(id, source);
    return plain;
  }
  function stamp(page: any, options: Pick<StampInput, "links" | "newId">) {
    const source = marked.get(page.id);
    const input = source ? { ...page, section: fhirSections(markdownToSections(source)) } : page;
    const makeId = options.newId;
    const stamped = stampPage(input, {
      links: options.links,
      person: token => identities.get(token),
      newId: makeId && (item => makeId({ ...item, text: text(item.text) })),
    });
    if (source) {
      stamped.section = page.section;
      if (stamped.extension) stamped.extension = JSON.parse(text(JSON.stringify(stamped.extension)));
    }
    return stamped;
  }
  return { handle, text, markdown, stamp };
}
