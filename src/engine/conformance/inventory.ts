import { practitionerCompartmentTypes } from "../search/compartment";
import { terminologySource } from "../search/terminology";
import { filterExtensions, filterPreference } from "../search/filter-profile";
// Derive resource codes, include targets and operation identity from the
// installed definitions. Controls and limits describe the native reader.
import { operations } from "../../conformance/operations";
import { childParam } from "../../childSearch";
import { MAX_BRANCHES } from "../../query";
import { disallowsTokenSystem, hasNarrative, isCanonical, isCanonicalDefinition, isCanonicalReference, isIdentifierToken, supportsTokenText, supportedIncludes } from "../search/traversal";
import { containedEnabled, parametersFor } from "../metadata";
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
export const systemInteractions = ["history-system", "batch", "search-system"];
export const release = "4.0.1";

export const readerNotes = [
  "GET metadata describes this R4 reader. Use GET Type, POST Type/_search, GET [base] or POST [base]/_search with application/x-www-form-urlencoded parameters. System search supports _type (comma-separated union or repeated intersection) and the common parameters (_id, _lastUpdated, _profile, _security, _source, _tag, _text, _list, _filter on common parameters). The R4 Practitioner compartment (`GET Practitioner/{id}/{Type}`, `POST Practitioner/{id}/{Type}/_search`, `GET Practitioner/{id}/*`, `POST Practitioner/{id}/*/_search`) is exposed strictly for resource types whose complete R4 Practitioner compartment parameters are indexed (" +
    practitionerCompartmentTypes.map((t) => "`" + t + "`").join(", ") +
    "). Requests for other member types, including wildcard searches with unsupported _type values, return 400. A Stoke space cannot serve as a compartment. Row-level security applies separately to the owner and each result. Missing, deleted or hidden owners return zero matches. Read one resource with GET Type/id or one version with GET Type/id/_history/version.",
  "POST a JSON Bundle of type batch to the FHIR base for 1 to 8 unconditional relative GETs in one authorized snapshot. Use instance reads, version reads and type searches. Limit the request to 64 KiB, each _count to 100 and their sum to 256 (default 50 per search, one per instance). Use standalone requests for Binary, history lists, continuations, reverse and iterative includes. Check each batch-response entry for its individual status.",
  "GET _history, Type/_history and Type/id/_history accept _since (inclusive recording instant) and _count (1–1000, default 100).",
  "For Binary reads, request application/fhir+json for the FHIR resource. GET and HEAD also support native downloads.",
  "Repeated ordinary filters intersect. Comma-separated alternatives within a filter form a union of up to 1,000 values. Empty ordinary parameters are ignored and omitted from the self link. Escape commas and pipes in literal values with a backslash before URL encoding.",
  "Search handling defaults to strict (`Prefer: handling=strict` or no `Prefer` header), returning 400 OperationOutcome for unknown parameters. Send `Prefer: handling=lenient` on type searches (GET, POST _search, or batch) to ignore unrecognized top-level search parameters. The self link omits ignored parameters. The response reports them in a warning OperationOutcome entry (`search.mode = \"outcome\"`) unless the request asks for counts only. The header `Preference-Applied: handling=lenient` confirms the mode. Unsupported modifiers on known parameters, invalid controls, and malformed values on known parameters still return 400 OperationOutcome.",
  "On Coding and CodeableConcept parameters with known source types, and on Task.status, :in and :not-in use a visible local ValueSet by URL, URL|version or ValueSet/id. Require exactly one visible match per reference. Use a complete unfiltered expansion with a matching total, or a compose whose groups each enumerate concepts for one system or import one local ValueSet by absolute canonical URL with optional version. Includes combine before exclusions. The engine never fetches external URLs. Cycles, mixed criteria, filters, multiple imports within one group and unresolved dependencies return 422 even under negation. Nested references share the request budgets. Repeated and excluded imports count toward the member limit. Mixed compose and expansion, versioned member systems, partial data and ambiguous resources are unsupported. :above and :below require system|code in one visible complete is-a CodeSystem. Both directions include the code itself. Missing or unsupported terminology returns 422. Each search allows 128 distinct lookups, 50,000 visited members and 50,000 bound members including repeats. Separate 8 MiB aggregate limits apply to resource bodies, materialized system/code pairs and bound JSON per plan. Version-required hierarchies and primitive metadata on interpreted fields are unsupported.",
  "Use _list to match visible members of a visible List by logical ID. Commas combine up to 1,000 IDs by union. Repeat for intersection. Current List entries marked deleted are excluded. Each occurrence costs one traversal unit. Local versioned references match the logical resource. Named lists are unsupported. In Task/$or, put _list inside a branch.",
  "Follow local references forward (owner:Practitioner.family), reverse (_has:Communication:part-of:sender) or mixed. Omit a forward target when the declared types and next index identify it uniquely. Every hop requires visibility. Separate clauses may match different targets. Ordinary paths, _filter, branches and include rules share 64 traversal units. Each step costs its depth starting at one. Wildcards expand to supported local reference fields. Each applicable field costs one unit at the root, with a minimum of one per expression. Repeating an iterative include on the next frontier costs the new depth per applicable field. A single ten-hop path costs 55 units. Exceeding this budget returns 422.",
  "Follow the next link unchanged. Each search or history link lasts two minutes from issuance and binds the snapshot to the caller and access revision. Each page issues a fresh next link when more results remain. A restart or changed access may require a new query.",
];

export const limitations = [
  "Unfiltered type searches in default or logical ID order without includes use revision-backed keyset paging. Other stored search results allow up to 1 million matches or 32 MiB compressed, whichever comes first. Reverse or iterative includes and in-memory union sorting allow 100,000 matches. Direct forward includes allow up to 100,000 distinct targets per page. Oversized snapshots fail with 422. Count-only requests with or without facets skip snapshot allocation.",
  "The reader omits transaction, resource writes, terminology expansion and remote reference resolution. Reverse and iterative includes allow up to 100,000 visible edges and 200,000 lookups per snapshot. Each applicable source and field costs one forward lookup or two reverse lookups for the current and versioned forms. Use a bounded page to limit the roots. Historical targets are terminal. Chained searches evaluate current target revisions and emit a path-wide OperationOutcome warning entry on HTTP responses whenever any visible resource along the chained edge references an updated or deleted visible revision.",
  "Only the listed parameters and modifiers are supported. Text search uses PostgreSQL simple word matching and quoted phrases without relevance ranking.",
];

export const matchRules: Record<string, string> = {
  composite:
    "Separate components with $. All components must match within a single repetition.",
  token:
    "Token policy v1 matches system and value case-sensitively for every system, independent of local CodeSystem records. Use code, system|code, |code or system| (bare value only without pipe syntax for boolean, uri and ContactPoint sources). Supports :not and :missing.",
  string:
    "Case- and accent-insensitive prefix by default. Prefix and :contains ignore apostrophes, trim edges and collapse whitespace. :exact preserves the original string. Supports :missing.",
  reference:
    "Relative references and same-server URLs can use a bare logical ID, Type/id, Type/id/_history/version, a typed modifier such as owner:Practitioner=p or this server's full URL. External URLs match literally. A bare ID matching more than one live visible target across declared target types fails with 400; untyped bare-ID searches exceeding 4,096 distinct target-type probes fail with 422. Supply Type/id or a :Type modifier to disambiguate. Supports :identifier (token matching on Reference.identifier), :not and :missing.",
  uri: "Literal URI. Supports :below and :above for hierarchical URLs at path segment boundaries, and :missing.",
  date: "Use eq, ne, gt, ge, lt, le, sa, eb or ap. Approximation expands the interval by 10% of the distance from its midpoint to the request time. Partial dates and timestamps without a time zone use UTC. A time without seconds covers one minute. Period values match by interval bounds and Timing values match by outer-limits bounds, with omitted start or end bounds treated as open. Date queries accept up to 18 fractional digits. Ordinary matching and sorting use PostgreSQL microsecond rounding, including carry into the next second. Use _id as a secondary sort for ties. _filter eq and ne preserve fractional digits and offset, treating Z and zero offset alike. Supports :missing.",
  quantity:
    "Use [prefix][number] for raw values, append ||code for a code or display unit, or |system|code for a coded unit. Supported prefixes are eq, ne, gt, ge, lt, le, sa, eb and ap. The UCUM system converts within each set (pg ng ug mg g kg), (mm cm m km [in_i] [ft_i]), (uL mL dL L m3), (ms s min h d wk mo a), (ng/mL ug/L ug/mL mg/L mg/dL g/L g/dL), (Pa kPa mm[Hg]), (K Cel [degF]) and (1 %). Other codes require literal matches. Mixed-unit ranges require a compatible coded UCUM query. SampledData choice branches are not indexed. Equality includes only values or intervals wholly inside the implicit precision window. Approximation tests overlap within ±10% in the requested unit with a minimum half-step. Orders use the converted lower or descending upper bound, falling back to raw values for unknown units. Sort within one dimension for meaningful comparisons. Supports :missing.",
  number:
    "Use eq, ne, gt, ge, lt, le or ap. Approximation allows 10% of the absolute value or half the last significant place, whichever is greater. Equality uses the supplied precision. Supports :missing.",
};

function describe(kind: string, p: Parameter) {
  if (p.code === "action-owner-state")
    return "Match owner and completion status on one action item with Practitioner/id$true or Practitioner/id$false.";
  if (p.code === "characteristic-value")
    return "Match one Group characteristic with code$value. Value can be a coded concept or boolean.";
  if (p.type === "composite" && p.component?.length) {
    const installed = parametersFor(kind);
    const parts = p.component
      .map((c) => installed.find((x) => x.url === c.definition))
      .filter((x): x is Parameter => !!x);
    if (parts.length === p.component.length) {
      return (
        "Separate components with $ (" +
        parts.map((c) => c.code + ":" + c.type).join("$") +
        "). All components must match within a single repetition."
      );
    }
  }
  if (p.type === "special" && p.code === "near")
    return "Match Location.position within a WGS84 spherical radius using latitude|longitude[|distance[|units]] (defaults to 10 km when distance is omitted, and km when units are omitted; supports km, m, cm, [mi_us], mi, [nmi_i], [ft_i], [yd_i]). Supports :missing.";
  if (p.type === "string" && p.code === "phonetic")
    return "Metaphone phonetic matching on name words (accent- and apostrophe-insensitive). Prefix on Metaphone codes by default; :exact matches exact Metaphone code equality (not original spelling or case); :contains matches a Metaphone code substring. Supports :missing.";
  if (p.code === "_id")
    return "Case-sensitive logical ID without a resource type or system. An explicit empty system (|id) is accepted. Supports :not and :missing.";
  if (disallowsTokenSystem(p))
    return "Exact bare value without pipe syntax. Supports :not and :missing.";
  if (p.code === "from-template")
    return "Exact URI, :below or :above at a path segment boundary for hierarchical URLs or relative template paths. Supports :missing.";
  if (isCanonical(p.expression) || isCanonicalReference(p))
    return p.type === "uri"
      ? "Canonical URL with optional |version and #fragment. Supports :below (versions of that canonical identity) and :missing."
      : "Canonical URL with optional |version and #fragment. Supports :below (versions of that canonical identity), :not and :missing.";
  if (isCanonicalDefinition(kind, p))
    return "Canonical definition URL with optional |version and #fragment matched against business version. Supports :below (hierarchical URL path or version prefix), :above (hierarchical URL path) and :missing.";
  if (isIdentifierToken(kind, p))
    return "Case-sensitive code, system|code, |code or system|. Supports :of-type (type-system|type-code|value on one Identifier), :text (prefix on type text/display), :not and :missing.";
  if (p.type === "token")
    return matchRules.token +
      (supportsTokenText(kind, p) ? " Supports :text for case- and accent-insensitive prefixes on display or concept text." : "") +
      (terminologySource(kind, p) ? " Supports :in, :not-in, :above and :below for local terminology." : "");
  return matchRules[p.type];
}

export const filterRules = {
  "Any noncomposite parameter": ["pr true", "pr false"],
  Token: ["eq", "ne", "exact", "in", "ni", "ss", "sb"],
  String: ["eq", "ne", "co", "sw", "ew", "gt", "lt", "ge", "le"],
  URI: ["eq", "ne", "co", "sw", "ew"],
  Date: ["eq", "ne", "gt", "lt", "ge", "le", "sa", "eb", "po", "ap", "co", "within"],
  Number: ["eq", "ne", "gt", "lt", "ge", "le", "ap", "co", "within"],
  Quantity: ["eq", "ne", "gt", "lt", "ge", "le", "sa", "eb", "ap", "within"],
  Reference: ["re"],
  "Full text (Stoke)": ["match", "phrase"],
};
export const expressionFilter = {
  name: "_filter",
  type: "special",
  definition: "http://hl7.org/fhir/SearchParameter/filter",
  documentation:
    "Combine indexed parameters with `and`, `or` and `not (...)`. Both binary operators have equal precedence and run left to right. Use parentheses to group conditions. String and token equality ignore case. For tokens this includes the namespace. Use Stoke `exact` to preserve ordinary token case. String ordering compares the Unicode code point of the first non-whitespace character after lowercasing it. For dates and numbers, `co` requires the stored interval to contain the entire query interval. `ap` uses the ordinary approximation tolerance. Stoke extends the operator table with case-sensitive URI comparisons. Tokens take code, system|code, |code or system| (bare values only without pipe syntax for boolean, uri and ContactPoint sources) and, for eq and ne, expand the R4 system shortcuts `loinc` (`http://loinc.org`), `snomed` (`http://snomed.info/sct`), `rxnorm` (`http://www.nlm.nih.gov/research/umls/rxnorm`) and `ucum` (`http://unitsofmeasure.org`) case-insensitively before an unescaped pipe. Two Stoke operators preserve ordinary search semantics in Boolean expressions. `exact` compares both token system and code case-sensitively without shortcut expansion. `within` applies the ordinary date, number or quantity equality range. Quantity eq requires the same point value in compatible units. The same namespace shortcuts apply to quantity systems and unit codes remain case-sensitive. The reference operator excludes canonical URLs. Number equality requires matching precision, including the exponent adjustment. Date equality requires matching precision and UTC offset. The ne operator requires at least one unequal value. Follow local references within the traversal budget, with unambiguous forward types (part-of.owner.family sw smith) and optional same-target constraints (part-of[status eq completed].owner pr true). R5 reverse comparison: _has:Communication:part-of:sender re Practitioner/p. Stoke extension: `_has:Task:part-of[status eq completed and owner re Practitioner/q]` requires one visible child matching the entire bracketed predicate. On Communication, `payload-text co \"quorum\"` checks a case-insensitive literal substring in one payload. Stoke also accepts typed hops such as `part-of:Task._text`. Use `match` for all words in any order or `phrase` for consecutive words in order on `_text` or Communication `payload-text` and `_content`. Only `_content match` combines words from multiple values. Phrases and literal substrings stay within one value. For example, `_has:Communication:part-of[sender re Practitioner/p and payload-text phrase \"ballot review\"]` requires one visible comment from p containing those adjacent words. Non-reference correlation is available for Group characteristic[code eq eligible].value eq true and DocumentReference relatesTo[code eq replaces].target re DocumentReference/one. Other non-reference brackets are unsupported. Each expression allows 8,192 UTF-16 code units, 127 comparisons, reverse predicates and logical operators combined, and 16 levels of parentheses or brackets.\n\n" +
    "On supported coded parameters, `in` and `ni` use local ValueSet membership and its negation. `ss` and `sb` test ancestors and descendants respectively, including the supplied code. Use the same operands as the corresponding :in, :not-in, :above and :below modifiers.\n\n" +
    "Use `Prefer: " + filterPreference + "` on type searches to reject Stoke-only operators and paths. " +
    "Check `Preference-Applied` before using results. A rejected expression returns 400 with an OperationOutcome naming an extension. " +
    "Check parameter support separately. The profile excludes these features.\n\n" +
    Object.entries(filterExtensions).map(([code, label]) => "- `" + code + "` — " + label).join("\n") +
    "\n\nAvailable operators in the default profile\n\n" +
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
    documentation: describe(type, p),
  }));
  searches.push(expressionFilter);
  if (hasNarrative(type))
    searches.push({
      name: "_text",
      type: "string",
      documentation:
        "Search rendered narrative text for words or a quoted phrase.",
    });
  if (type === "Communication")
    searches.push({
      name: "payload-text",
      type: "string",
      documentation:
        "Search one Communication payload.contentString for words or a quoted phrase. Ignores metadata and attachment contents.",
    }, {
      name: "_content",
      type: "string",
      documentation:
        "Search Communication primitive values across fields, including metadata and rendered narrative. Quoted phrases stay within one value. Excludes base64 and sealed calendar extensions. Use payload-text for comments.",
    });
  if (type === "Task")
    searches.push({
      name: "issue-discovery",
      type: "string",
      documentation:
        "Search Task narrative for words or a quoted phrase. Unquoted multi-word searches can also combine summary with workgroup or specification terms.",
    });
  return {
    type,
    searches,
    includes: supportedIncludes(type, false),
    revIncludes: supportedIncludes(type, true),
  };
});

// Probe the public parser, so adding another Task parameter cannot silently
// turn it into a documented sort or facet key when its type is ineligible.
function accepts(code: string, option: "_sort" | "_facet") {
  try {
    workbenchPlan(
      new URLSearchParams({ branch: "Task?_id=probe", [option]: code }),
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
    name: "_maxresults",
    type: "positiveInt",
    documentation:
      "Set equal to _count for one page without a cursor. Use _total=none to omit the total or _total=accurate for the full count. Both support _offset on a fresh search. Includes apply to the returned page. Task facets still count all visible matches. Excludes unions.",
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
      "Use true for the R4 summary, text for narrative and essential fields, data to omit the narrative, count for just the search total, or false for full resources. Reduced results retain required fields and modifiers. Text cannot be combined with includes. Use either a reduced summary or _elements. Read and vread accept all modes except count.",
  },
  {
    name: "_total",
    type: "code",
    documentation:
      "Accepts accurate, estimate or none. The reader supplies an exact total except for bounded previews.",
  },
  {
    name: "_elements",
    type: "string",
    documentation:
      "Repeated lists of comma-separated top-level names combine on search, read and vread. Field selection restricts matches while preserving mandatory, modifier, requested choice and referenced contained elements. A type prefix such as Task.identifier enables projection on both matches and includes. Bare names then apply to all types. Reduced resources carry a SUBSETTED tag.",
  },
  {
    name: "_stoke-excerpt",
    type: "boolean",
    documentation:
      "Set to true on a Task or Composition text search with _elements and _total=none to include a matched excerpt extension. Cursor pages retain the original query and resource versions.",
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
      "Repeat Source:reference, Source:reference:Target, Source:* or * to include visible local targets. Use _include:iterate to also follow that rule from included resources.",
  },
  {
    name: "_revinclude",
    type: "string",
    documentation:
      "Repeat Source:reference, Source:reference:Target, Source:* or * to include visible resources referring to each match. Use _revinclude:iterate to also follow that rule from included resources. Each page deduplicates by identity and version. Total counts only matches.",
  },
  { name: "_facet", type: "string", documentation: facetNotes[0] },
  ...(containedEnabled
    ? [
        {
          name: "_contained",
          type: "code",
          documentation:
            "Search contained resources on type searches with true (contained only), both (standalone and contained) or false (default, standalone only). Inherits parent container row-level security and delegation. Excludes system searches, compartments, unions, _filter, _list, _facet, _maxresults, _stoke-excerpt, reverse chaining, and reverse or iterative includes.",
        },
        {
          name: "_containedType",
          type: "code",
          documentation:
            "Requires _contained=true or _contained=both. Use container (default) to return deduplicated parent containers, or contained to return matched contained resources with ContainerType/id#fragment fullUrl values.",
        },
      ]
    : []),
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
      .filter((c) => !["_include", "_revinclude", "_maxresults", "_stoke-excerpt", "_contained", "_containedType"].includes(c.name))
      .map((c) => ({
        ...c,
        use: "in",
        min: 0,
        max: c.name === "_facet" || c.name === "_elements" ? "*" : "1",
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
