import type { ScopedService } from ".";
import type { IO } from "../../blocks/resolve";
import { outlineRow } from "../../wiki/outlineServer";
import { parseResource } from "../wire";
import { SearchError } from "../query";

// All paths go to the embedded reader, including opaque continuation links.
// Never resolve a link with a network fetch or fall back to the public cache.
export function pageReads(service: ScopedService, who?: string) {
  const base = service.base + "/";
  async function get(path: string) {
    const url = new URL(path, base);
    if (!url.href.startsWith(base))
      throw new SearchError("Unexpected workspace URL");
    const r = await service.handle(
      new Request(url),
      who && "Practitioner/" + who
    );
    if (!r.ok)
      throw new SearchError("Workspace resource unavailable", r.status);
    return parseResource(await r.text());
  }
  async function all(path: string) {
    const bundle = await get(path);
    const entries = [...(bundle.entry ?? [])];
    const seen = new Set<string>();
    let next = bundle.link?.find((l: any) => l.relation === "next")?.url;
    while (next) {
      if (seen.has(next)) throw new SearchError("Repeated continuation", 500);
      seen.add(next);
      const part = await get(next);
      entries.push(...(part.entry ?? []));
      next = part.link?.find((l: any) => l.relation === "next")?.url;
    }
    return { ...bundle, link: undefined, entry: entries };
  }
  const io: IO = {
    get,
    union(branches, sort, count) {
      const query = new URLSearchParams({ _count: String(count), _sort: sort });
      for (const path of branches) query.append("branch", path);
      return get("Task/$or?" + query);
    },
  };
  async function outline(id: string) {
    await get("Group/" + id);
    const result = await all(
      "Composition?subject=Group/" +
        id +
        "&status=final,amended&_elements=title,type,category,subject,status,date,extension,event&_count=500"
    );
    return result.entry.map((e: any) => outlineRow(e.resource)).filter(Boolean);
  }
  return { io, outline, all, get };
}
