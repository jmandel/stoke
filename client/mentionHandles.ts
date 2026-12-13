import { mentionsOf, proseOnly, handlePattern } from "../src/blocks/model";
import type { User } from "../src/model";

// Prefer stable ids when logins are missing or ambiguous in an import.
const cache = new WeakMap<Map<string, User>, ReturnType<typeof indexPeople>>();
export function peopleIndex(users: Map<string, User>) {
  const existing = cache.get(users);
  if (existing) return existing;
  const index = indexPeople(users);
  cache.set(users, index);
  return index;
}
function indexPeople(users: Map<string, User>) {
  const byHandle = new Map<string, User | null>();
  const people = Array.from(users.values(), (person) => {
    if (person.login) {
      const key = person.login.toLowerCase();
      byHandle.set(key, byHandle.has(key) ? null : person);
    }
    return { person, text: (person.name + " " + person.id + " " + (person.login ?? "")).toLowerCase() };
  });
  for (const { person } of people) byHandle.set(person.id.toLowerCase(), person);
  return {
    resolve(handle: string) {
      return byHandle.get(handle.toLowerCase());
    },
    display(text: string) {
      return text.replace(handlePattern, (source, handle) => {
        const user = byHandle.get(handle.toLowerCase());
        return user ? "@" + user.name : source;
      });
    },
    handle(person: User) {
      const login = person.login;
      return login && byHandle.get(login.toLowerCase()) === person ? login : person.id;
    },
    find(query: string) {
      const q = query.toLowerCase();
      const found = people.filter((p) => p.text.includes(q));
      const exact = byHandle.get(q);
      const matches = found.filter((p) => p.person !== exact && p.text.startsWith(q));
      return [
        ...new Set([...(exact ? [exact] : []), ...matches.map((x) => x.person), ...found.map((x) => x.person)]),
      ].slice(0, 6);
    },
    recipients(text: string) {
      const refs = new Set<string>();
      for (const handle of mentionsOf(text)) {
        const user = byHandle.get(handle.toLowerCase());
        if (user) refs.add(user.id);
      }
      return [...refs].map((id) => ({ reference: "Practitioner/" + id }));
    },
  };
}

export function typingMention(text: string, caret: number) {
  const prefix = text.slice(0, caret);
  const match = prefix.match(/(?:^|[^\w`/])@([\w.-]{0,64})$/);
  if (!match || match[1].endsWith(".") || /[\w-]/.test(text[caret] ?? "")) return;
  const start = caret - 1 - match[1].length;
  if (!proseOnly(text.slice(0, start) + "\u0000" + text.slice(caret)).includes("\u0000")) return;
  return { start, end: caret, query: match[1] };
}
