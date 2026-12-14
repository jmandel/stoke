import { definitions } from "../../conformance/definitions";
import { PROFILE_ISSUE } from "../../model";
import { SearchError } from "../query";

// Compile only the direct cardinalities and the two open slicing rules in
// Stoke's issue differential. No general profile validation claim.
function compile() {
  const sd = definitions([]).find((d: any) => d.url === PROFILE_ISSUE);
  const elements: any[] = sd.differential.element;
  return elements
    .filter((e) => /^Task\.\w+$/.test(e.path))
    .map((e) => {
      const name = e.path.slice(5);
      const children = elements.filter(
        (c) => c.id.startsWith(e.id + ".") && c.path.split(".").length === 3
      );
      const discriminator =
        e.sliceName &&
        (name === "extension"
          ? e.type[0].profile[0]
          : name === "identifier"
          ? children.find((c) => c.fixedUri)?.fixedUri
          : null);
      if (e.sliceName && !discriminator)
        throw Error("Unsupported issue slice " + e.id);
      return (task: any) => {
        const raw = task[name] ?? task["_" + name];
        const all = raw == null ? [] : Array.isArray(raw) ? raw : [raw];
        const selected = discriminator
          ? all.filter(
              (x) =>
                x[name === "extension" ? "url" : "system"] === discriminator
            )
          : all;
        if (selected.length < (e.min ?? 0) || selected.length > Number(e.max))
          throw new SearchError("Issue cardinality " + e.id, 422);
        if (e.sliceName)
          for (const child of children) {
            const field = child.path.split(".")[2];
            if (child.min && selected.some((x) => x[field] == null))
              throw new SearchError("Missing " + child.id, 422);
          }
      };
    });
}
let rules: ReturnType<typeof compile> | undefined;
export function checkIssue(task: any) {
  if (task?.resourceType !== "Task")
    throw new SearchError("Expected issue Task", 422);
  for (const check of (rules ??= compile())) check(task);
}
