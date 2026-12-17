import { NS } from "../../model";

export const filterBoundaryUrl = NS + "/StructureDefinition/filter-portable-boundary";
export const filterPreference = "filter-profile=r4";

export const filterExtensions = {
  "typed-hop": "Explicit target type on a forward hop",
  "reverse-predicate": "Reverse _has comparison",
  "bracketed-reverse": "Correlated _has predicate in brackets",
  "uri-comparison": "Case-sensitive URI comparisons other than presence",
  exact: "Case-sensitive token equality",
  within: "Ordinary date, number or quantity equality range",
  match: "Full-text word matching",
  phrase: "Consecutive words in order",
  "content-substring": "Literal substring on Communication _content or payload-text",
} as const;

export type FilterExtension = keyof typeof filterExtensions;
