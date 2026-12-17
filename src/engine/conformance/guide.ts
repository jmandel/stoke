import { filterExtensions } from "../search/filter-profile";
import {
  SEARCH_PARAMS,
  searchParameter,
} from "../../conformance/search-params";
import { capability } from "../capability";
import { generation, parametersFor } from "../metadata";
import { actionState } from "../metadata/composite";
import core from "../metadata/r4.json";
import { facetDefinition, parts } from "./facet";
import {
  childNote,
  controls,
  expressionFilter,
  facetNotes,
  limitations,
  matchRules,
  readerNotes,
  resources,
  taskExpression,
  unionOperation,
} from "./inventory";

export function inventory() {
  const definitions = new Map<
    string,
    ReturnType<typeof parametersFor>[number]
  >();
  for (const { type } of resources) {
    for (const p of parametersFor(type)) definitions.set(p.url, p);
  }
  return {
    generation,
    package: core.package,
    sourceHash: core.sourceHash,
    definitions: [...definitions.values()],
    resources,
    controls,
    filterExtensions,
    unionOperation,
    facetDefinition,
    limitations,
  };
}

// Core SearchParameters are referenced by canonical URL. Include the complete
// Stoke definitions so an offline client can inspect the composite components.
export function bundle() {
  const installedUrls = new Set(
    resources.flatMap(({ type }) => parametersFor(type).map((p) => p.url))
  );
  const definitions = [
    unionOperation,
    facetDefinition,
    ...SEARCH_PARAMS.map(searchParameter).filter((p) => installedUrls.has(p.url)),
    ...(installedUrls.has(actionState.url) ? [actionState] : []),
  ];
  return {
    resourceType: "Bundle",
    type: "collection",
    entry: [
      {
        fullUrl: "urn:uuid:7349b766-e4ac-4bcc-b22c-afd7f05f089a",
        resource: capability(),
      },
      ...definitions.map((resource) => ({ fullUrl: resource.url, resource })),
    ],
  };
}

const code = (s: string) => "`" + s + "`";
const list = (names: string[]) => names.map(code).join(", ");

export function guide() {
  const common = parametersFor("Resource").map((p) => p.code);
  const text = resources.filter(
    (r) => !r.searches.some((p) => p.name === "_text")
  );
  const examples = new URLSearchParams([
    ["branch", "Task?status=requested"],
    ["branch", "Task?owner=Practitioner/person"],
    ["_facet", "status"],
    ["_count", "20"],
  ]);
  return (
    [
      "# Stoke engine reader guide",
      "Generated from " +
        code(core.package) +
        " and the installed Stoke definitions. Run " +
        code("bun scripts/engine-conformance.ts --write") +
        " after changing the search contract. Use " +
        code("--check") +
        " to detect drift, " +
        code("--inventory") +
        " for JSON client hints and " +
        code("--bundle") +
        " for the R4 metadata and Stoke definitions.",
      ...readerNotes,
      "## Search filters",
      "All " +
        resources.length +
        " resource types support " +
        list(common) +
        ". Use `_text` on rendered narrative except for " +
        list(text.map((r) => r.type)) +
        ". Use `payload-text` on Communication to search individual payload strings. Use `_content` for words anywhere in the Communication, including its metadata. A quoted phrase must occur within one value.",
      ...Object.entries(matchRules).map(
        ([name, rule]) => "- **" + name + "** — " + rule
      ),
      ...[
        ...new Map(
          resources
            .flatMap((r) => r.searches)
            .filter(
              (p) => p.definition && p.documentation !== matchRules[p.type]
            )
            .map((p) => [p.name, p.documentation])
        ).entries(),
      ].map(([name, rule]) => "- " + code(name) + " — " + rule),
      "### Boolean expressions with `_filter`",
      "Every resource type accepts the following subset of [R4 expressions](https://hl7.org/fhir/R4/search_filter.html). " +
        expressionFilter.documentation,
      "For Group.characteristic and DocumentReference.relatesTo, brackets constrain one repetition. Compare code and value within characteristic, or code and target within relatesTo. The value parameter selects coded concepts and booleans. Token fields support eq, ne and exact, references support re, and both support pr.",
      "For example, find tasks whose summary contains a phrase and that are either requested or assigned to a particular practitioner. Quote phrases as JSON strings, then URL-encode the whole expression as one parameter.",
      code(taskExpression),
      "### Additional filters by resource type",
      ...resources.flatMap(({ type, searches }) => {
        const local = searches.filter((p) => !p.name.startsWith("_"));
        if (!local.length) return [];
        const groups = Object.keys(matchRules).flatMap((kind) => {
          const names = local.filter((p) => p.type === kind).map((p) => p.name);
          return names.length ? ["- " + kind + " — " + list(names)] : [];
        });
        return ["**" + type + "**", groups.join("\n")];
      }),
      "## Ordinary search controls",
      ...controls.map((c) => "- " + code(c.name) + " — " + c.documentation),
      "For ordinary searches, sort on indexed fields other than composites, `_filter`, `_text`, `_content`, `payload-text` and `issue-discovery`. Use `_facet` only on Task.",
      childNote,
      "## Task/$or",
      unionOperation.description + " " + unionOperation.comment,
      ...unionOperation.parameter.map(
        (p) =>
          "- " +
          code(p.name) +
          " (" +
          p.use +
          ", " +
          p.type +
          ", " +
          p.min +
          ".." +
          p.max +
          ") — " +
          p.documentation
      ),
      "## Task facet buckets",
      ...facetNotes,
      "Each bucket contains a field, a count and exactly one of value or missing.",
      ...parts.map(
        (p) =>
          "- " +
          code(p.name) +
          " (" +
          p.types.join(" or ") +
          ") — " +
          p.description
      ),
      "## Examples",
      [
        "```http",
        "GET Group?characteristic-value=eligible%24true",
        "GET Group?" + new URLSearchParams({ _filter: "characteristic[code eq eligible].value eq true" }),
        "GET DocumentReference?" + new URLSearchParams({ _filter: "relatesTo[code eq replaces].target re DocumentReference/earlier" }),
        "GET Composition?action-owner-state=Practitioner%2Fperson%24true",
        "GET Task?owner:Practitioner.family=smith&_include=Task:owner",
        "GET Task?_revinclude=Communication:part-of&_include:iterate=Communication:sender",
        "GET Task?_id=example&_include=*&_revinclude=Communication:*",
        "GET Task?" + new URLSearchParams({ _filter: taskExpression }),
        "GET Task/$or?" + examples,
        "```",
      ].join("\n"),
      "## Limits",
      ...limitations,
    ].join("\n\n") + "\n"
  );
}
