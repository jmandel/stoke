// Derive resource codes, include targets and operation identity from the
// installed definitions. Controls and limits describe the native reader.
import { operations } from "../../conformance/operations";
import { childParam } from "../../childSearch";
import { MAX_BRANCHES } from "../../query";
import { parametersFor } from "../metadata";
import type { Parameter } from "../metadata";
import { facetUrl, workbenchPlan } from "../workbench";
import wire from "../wire/r4.json";

export const interactions = [
  "read",
  "vread",
  "history-instance",
  "history-type",
  "search-type",
];
export const systemInteractions = ["history-system"];
export const release = "4.0.1";

export const readerNotes = [
  "GET metadata describes this R4 reader. Use GET Type or POST Type/_search with application/x-www-form-urlencoded parameters. Read one resource with GET Type/id or one version with GET Type/id/_history/version.",
  "GET _history, Type/_history and Type/id/_history accept _since (inclusive recording instant) and _count (1–1000, default 100).",
  "For Binary reads, request application/fhir+json for the FHIR resource. GET and HEAD also support native downloads.",
  "Repeated ordinary filters intersect. Comma-separated alternatives within a filter form a union of up to 1,000 values. Escape commas and pipes in literal values with a backslash before URL encoding.",
  "Use one typed forward hop such as owner:Practitioner.family or one reverse hop such as _has:Communication:part-of:sender. Each reverse clause may match a different visible child.",
  "Follow the next link unchanged. Each search or history link lasts two minutes from issuance and binds the snapshot to the caller and access revision. Each page issues a fresh next link when more results remain. A restart or changed access may require a new query.",
];

export const limitations = [
  "Ordered searches allow up to 1 million matches or 32 MiB compressed, whichever comes first. Facets, includes and in-memory union sorting allow 100,000 matches and up to 100,000 distinct includes. Oversized snapshots fail with 422. Counts without facets do not allocate a snapshot.",
  "The reader omits system search, batch, transaction, resource writes, terminology expansion, remote reference resolution and _revinclude.",
  "Only the listed parameters and modifiers are supported. Text search uses PostgreSQL simple word matching and quoted phrases without relevance ranking.",
];

export const matchRules: Record<string, string> = {
  composite:
    "Match owner and completion status on one action item with Practitioner/id$true or Practitioner/id$false.",
  token:
    "Exact code, system|code, |code or system|. Supports :not and :missing.",
  string:
    "Case-insensitive prefix by default. Supports :contains, case-sensitive :exact and :missing.",
  reference:
    "Relative references can use a bare logical ID or Type/id. Versioned references and absolute URLs match literally. Supports :not and :missing.",
  uri: "Literal URI. Supports :missing.",
  date: "Use eq, ne, gt, ge, lt, le, sa or eb. Partial dates use UTC. Time precision extends to microseconds. Supports :missing.",
  number:
    "Use eq, ne, gt, ge, lt or le. Equality uses the supplied precision. Supports :missing.",
};

function describe(p: Parameter) {
  switch (p.code) {
    case "_id":
      return "Logical ID without a resource type or system. Supports :not and :missing.";
    case "_profile":
      return "Canonical URL with optional |version. Supports :missing.";
    case "questionnaire":
      return "Canonical URL with optional |version. Supports :not and :missing.";
    case "from-template":
      return "Exact URI or :below for a template prefix. Supports :missing.";
    default:
      return matchRules[p.type];
  }
}

export const filterRules = {
  "Any noncomposite parameter": ["pr true", "pr false"],
  Token: ["eq"],
  String: ["eq", "co", "sw", "ew"],
  "Date or number": ["eq", "gt", "lt", "ge", "le"],
  Reference: ["re"],
};
export const expressionFilter = {
  name: "_filter",
  type: "string",
  documentation:
    "Combine indexed parameters with `and`, `or` and `not (...)`. Both binary operators have equal precedence and run left to right. Use parentheses to group conditions. String and token equality ignore case. Tokens take code or system|code. The reference operator excludes canonical questionnaire URLs. Other operators, modifiers, chains and nested paths are unsupported. Each expression allows 8,192 UTF-16 code units, 127 comparisons and logical operators combined, and 16 levels of parentheses.\n\n" +
    Object.entries(filterRules)
      .map(
        ([type, ops]) =>
          "- " + type + " — " + ops.map((op) => "`" + op + "`").join(", ")
      )
      .join("\n"),
};
export const taskExpression =
  '(status eq requested or owner re Practitioner/person) and summary co "search prefixes"';

export type Search = {
  name: string;
  type: string;
  definition?: string;
  documentation: string;
};
export const resources = wire.resources.map((type) => {
  const params = parametersFor(type);
  const searches: Search[] = params.map((p) => ({
    name: p.code,
    type: p.type,
    definition: p.url,
    documentation: describe(p),
  }));
  searches.push(expressionFilter);
  if (Object.hasOwn(wire.shapes[type as keyof typeof wire.shapes], "text"))
    searches.push({
      name: "_text",
      type: "string",
      documentation:
        "Search rendered narrative text for words or a quoted phrase.",
    });
  if (type === "Communication")
    searches.push({
      name: "_content",
      type: "string",
      documentation:
        "Search each payload.contentString separately for words or a quoted phrase.",
    });
  return {
    type,
    searches,
    includes: params
      .filter((p) => p.type === "reference")
      .map((p) => type + ":" + p.code),
  };
});

// Probe the public parser, so adding another Task parameter cannot silently
// turn it into a documented sort or facet key when its type is ineligible.
function accepts(code: string, option: "_sort" | "_facet") {
  try {
    workbenchPlan(
      new URLSearchParams({ branch: "Task?status=requested", [option]: code }),
      true
    );
    return true;
  } catch {
    return false;
  }
}
const taskCodes = parametersFor("Task").map((p) => p.code);
export const facetFields = taskCodes.filter((code) => accepts(code, "_facet"));
const sortFields = taskCodes.filter(
  (code) => code !== "_id" && accepts(code, "_sort")
);
export const facetNotes = [
  "Task and Task/$or accept repeated _facet values or comma-separated codes. Counts include every distinct visible Task in the result before paging. Repeated values count once per Task.",
  "Each nonzero bucket uses Bundle.meta.extension with URL " +
    facetUrl +
    ". Hidden reference targets contribute no values. A field without a visible indexed value counts as missing. More than 10,000 buckets fails with 422.",
  "Supported fields are " + facetFields.join(", ") + ".",
];
export const childNote =
  "Use " +
  childParam +
  " with a URL-encoded query of up to 16 simple filters and 2,048 characters to constrain one Task.partOf child. Use this filter only once and in a single branch.";

export const controls = [
  {
    name: "_count",
    type: "unsignedInt",
    documentation:
      "Page size from 0 to 1000, default 50. Zero returns only the count.",
  },
  {
    name: "_offset",
    type: "unsignedInt",
    documentation:
      "Start a fresh search at this zero-based offset, up to 2147483647.",
  },
  {
    name: "_summary",
    type: "code",
    documentation:
      "Use count for the exact total without rows or false for a normal page.",
  },
  {
    name: "_total",
    type: "code",
    documentation:
      "Accepts accurate, estimate or none. The reader always supplies an exact total.",
  },
  {
    name: "_elements",
    type: "string",
    documentation:
      "Comma-separated top-level names. Reduced matches carry a SUBSETTED tag.",
  },
  {
    name: "_sort",
    type: "string",
    documentation:
      "Up to 12 comma-separated indexed fields. Prefix a descending field with a minus sign. Missing values sort last. Logical ID breaks ties.",
  },
  {
    name: "_include",
    type: "string",
    documentation:
      "Repeat Type:reference for visible local targets. No wildcard or iteration.",
  },
  { name: "_facet", type: "string", documentation: facetNotes[0] },
  {
    name: "_cursor",
    type: "string",
    documentation: "Opaque continuation, used alone on the original endpoint.",
  },
];
const or = operations.find((o) => o.code === "or")!;
export const unionOperation = {
  ...or,
  comment:
    "GET Task/$or accepts the following parameters. Use branch for an initial search, or _cursor alone for a continuation. " +
    childNote,
  parameter: [
    {
      name: "branch",
      use: "in",
      min: 0,
      max: String(MAX_BRANCHES),
      type: "string",
      documentation:
        "An initial request needs 1–" +
        MAX_BRANCHES +
        " URL-encoded Task? searches containing filters only. Put controls outside the branches.",
    },
    ...controls
      .filter((c) => c.name !== "_include")
      .map((c) => ({
        ...c,
        use: "in",
        min: 0,
        max: c.name === "_facet" ? "*" : "1",
        documentation:
          c.name === "_sort"
            ? "Defaults to -_lastUpdated. Use up to 12 fields from " +
              sortFields.join(", ") +
              ". Use _id alone for logical order."
            : c.documentation,
      })),
    {
      name: "return",
      type: "Bundle",
      use: "out",
      min: 1,
      max: "1",
      documentation:
        "A searchset Bundle with exact total and optional facet counts in meta.extension.",
    },
  ],
};
