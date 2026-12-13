import { CS_WIKI } from "../wiki/model";
import type { IO } from "./resolve";

// Resolve the live tree at read time. Stamping a list of descendants on the
// report would silently miss new minutes. Stop before issuing an oversized
// _id query or treating the first page of descendants as the entire branch.
export async function branchIds(roots: string[], io: IO) {
  const limit = 100;
  const ids = new Set<string>();
  let level = [...new Set(roots)];
  if (!level.length || level.some((id) => !/^[A-Za-z0-9.-]{1,64}$/.test(id)))
    throw Error("A branch needs a page ID, such as cf-510234652.");
  for (let step = 0; level.length; step++) {
    if (step > 12 || level.length > limit || level.join(",").length > 4500)
      throw Error("This report spans too many pages. Choose a smaller branch or filter by space and label.");
    const scope =
      step === 0 ? "_id=" + level.join(",") : "parent-page=" + level.map((id) => "Composition/" + id).join(",");
    const bundle = await io.get(
      "Composition?type=" +
        encodeURIComponent(CS_WIKI) +
        "|wiki-page&status=final,amended&category:not=archived&" +
        scope +
        "&_elements=id&_count=101",
    );
    if (bundle?.resourceType !== "Bundle" || bundle.link?.some((l: any) => l.relation === "next"))
      throw Error("Could not read the whole branch. Choose a smaller branch or filter by space and label.");
    const found = (bundle.entry ?? []).map((e: any) => e.resource?.id).filter(Boolean) as string[];
    if (!step && level.some((id) => !found.includes(id)))
      throw Error("A selected page is missing or archived. Review the report scope.");
    level = found.filter((id) => !ids.has(id));
    for (const id of level) ids.add(id);
    if (ids.size > limit || [...ids].join(",").length > 4500)
      throw Error("This report spans too many pages. Choose a smaller branch or filter by space and label.");
  }
  return [...ids];
}
