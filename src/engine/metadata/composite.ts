import { EXT_ACTION } from "../../blocks/checklist";
import { searchParameter } from "../../conformance/search-params";

export const actionState = searchParameter({
  id: "composition-action-owner-state",
  base: "Composition",
  code: "action-owner-state",
  type: "composite",
  description: "An owner and completion flag on the same action item.",
  expression: `Composition.extension('${EXT_ACTION}')`,
  component: [
    { id: "composition-action-owner", expression: "extension('owner').value" },
    { id: "composition-action-done", expression: "extension('done').value" },
  ],
});

// Bind local child names to installed component parameters. Keep ordinary
// resource names separate, e.g. Group.code describes the group itself.
export type Repetition = { path: string; fields: ReadonlyMap<string, string> };
const repeats = new Map<string, Repetition>([
  [
    "Group",
    {
      path: "characteristic",
      fields: new Map([
        ["code", "characteristic"],
        ["value", "value"],
      ]),
    },
  ],
  [
    "DocumentReference",
    {
      path: "relatesTo",
      fields: new Map([
        ["code", "relation"],
        ["target", "relatesto"],
      ]),
    },
  ],
]);
export function repetition(kind: string) {
  return repeats.get(kind);
}
export const repeatKinds = [...repeats.keys()];

// The pinned R4 package uses singleton casts on repeating components and
// spells the dateTime type with an uppercase D in some relative paths.
export const scalarTypes = new Set(["token", "reference", "date", "number", "quantity", "uri", "string"]);
export function normalizeComposite(expr: string): string {
  return expr
    .replace(/\(([^()]+?)\s+as\s+([A-Za-z]+)\)/g, "$1.ofType($2)")
    .replace(/\.as\(\s*([A-Za-z]+)\s*\)/g, ".ofType($1)")
    .replace(/\.ofType\(\s*DateTime\s*\)/g, ".ofType(dateTime)")
    .replace(/hasExtension\(('[^']+')\)/g, "extension($1).exists()");
}
