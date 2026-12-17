import { importSourceOf } from "../../src/connectathon/model";
import { scanAll } from "../../src/scan";

export type Revision = {
  id: string;
  n: number;
  date: string;
  author?: string;
  display?: string;
  title: string;
};

// The Composition's own id can change independently of the imported page id.
export function sourcePageId(composition: unknown) {
  const id = importSourceOf(composition)?.pageId;
  return id && /^[1-9]\d*$/.test(id) ? id : undefined;
}

function sourceVersion(doc: any, source: string) {
  const key = doc.identifier?.find((i: any) => i.system === "https://confluence.hl7.org/content/version");
  const match = /^([1-9]\d*)\/([1-9]\d*)$/.exec(key?.value);
  if (match?.[1] === source && Number.isSafeInteger(Number(match[2]))) return Number(match[2]);
}

export async function sourceRevisions(page: string, source: string, get: (path: string) => Promise<any>) {
  const docs = await scanAll(
    "DocumentReference?related=Composition/" + page +
      "&status=superseded&_elements=id,identifier,date,author,description&_count=500",
    get
  );
  const versions: Revision[] = [];
  for (const doc of docs) {
    const n = sourceVersion(doc, source);
    if (!n) continue;
    const by = doc.author?.[0];
    versions.push({
      id: doc.id,
      n,
      date: doc.date,
      author: /^Practitioner\/([A-Za-z0-9.-]{1,64})$/.exec(by?.reference)?.[1],
      display: by?.display,
      title: doc.description,
    });
  }
  return versions.sort((a, b) => b.n - a.n);
}
