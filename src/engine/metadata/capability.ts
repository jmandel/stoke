// Offline capability, configuration and serving-state reporting for R4 4.0.1.
// Separates demonstrated engine capability from profile selection and serving
// state without introducing any runtime registry or modifying r4.json.
import { SEARCH_PARAMS } from "../../conformance/search-params";
import wire from "../wire/r4.json";
import { actionState } from "./composite";
import { additions } from "./config";
import { expressionTypes } from "./expression-types";

export type Definition = {
  resourceType?: string;
  url: string;
  version?: string;
  code: string;
  type: string;
  expression?: string;
  base?: string[];
  target?: string[];
  component?: { definition: string; expression: string }[];
};

export type CapabilityStatus =
  | "demonstrated"
  | "candidate"
  | "gap"
  | "source-definition";

export type DeferredSelector =
  | "direct-path"
  | "outside-direct:composite"
  | "outside-direct:union-or-non-base-root"
  | "outside-direct:complex-fhirpath"
  | "outside-direct:non-direct-datatype";

export type OmissionClass = "choice" | "unverified" | "blocked";

export type IntegrationStage =
  | "workspace-integrated"
  | "local-candidate"
  | "unintegrated";

export type AssignmentReport = {
  url: string;
  base: string;
  code: string;
  multiBase: boolean;
  disposition: string;
  capability: {
    status: CapabilityStatus;
    type: string;
    sourceTypes: string[];
    modifiers: string[];
    limits: string[];
    selector?: DeferredSelector;
    reason?: string;
    evidence: string[];
    untested?: string[];
    trackerIds?: string[];
  };
  configuration: {
    profiles: string[];
    alternativeProfiles?: string[];
    special?: string;
    dependencies: string[];
    omission?: OmissionClass;
    policyNote?: string;
  };
  serving: {
    defaultBuild: "advertised" | "not-advertised";
    inheritedAcross: number;
    stage: IntegrationStage;
    deployment: "untracked-in-source";
  };
};

export type UnboundReport = {
  url: string;
  code: string;
  type: string;
  expression?: string;
  reason: "missing-base";
  capability: {
    status: "source-definition";
    type: string;
    reason: "missing-base-and-expression" | "missing-base";
    evidence: string[];
    untested: string[];
  };
  configuration: {
    profiles: string[];
    dependencies: string[];
    omission: "blocked";
  };
  serving: {
    defaultBuild: "not-advertised";
    inheritedAcross: 0;
    stage: "unintegrated";
    deployment: "untracked-in-source";
  };
};

export type InventorySummary = {
  definitions: {
    total: number;
    bound: number;
    unbound: number;
    multiBase: number;
  };
  assignments: {
    total: number;
    byDisposition: {
      installed: number;
      special: number;
      deferred: number;
      blocked: number;
    };
    deferredRouting: {
      directPathAccepted: number;
      outsideDirectSelector: number;
      outsideDirectBreakdown: {
        composite: number;
        "union-or-non-base-root": number;
        "complex-fhirpath": number;
        "non-direct-datatype": number;
      };
    };
    byCapability: Record<CapabilityStatus, number>;
    byBlocker: Record<string, number>;
    byOmission: Record<OmissionClass, number>;
    byServing: {
      advertised: number;
      "not-advertised": number;
    };
  };
  inherited: {
    resourceCommon: number;
    narrativeText: number;
    filter: number;
    communicationContent: number;
    total: number;
  };
};

export type ServingState = {
  defaultBuild: {
    profile: string;
    r4SourceHash: string;
    r4Sha256: string;
    stage: "workspace-integrated";
    deployment: "untracked-in-source";
    declared: {
      installed: number;
      installedResourceCommon: number;
      installedTypeSpecific: number;
      special: number;
    };
    inheritedConcrete: {
      resourceCommon: number;
      narrativeText: number;
      filter: number;
      communicationContent: number;
      total: number;
    };
    stokeCustom: {
      indexed: number;
      specialText: number;
    };
    advertisedConcreteTotal: number;
  };
  localCandidateBuilds: {
    id: string;
    stage: "local-candidate";
    deployment: "none";
    evidence: string[];
    demonstratedAssignments: string[];
    partialAssignments: string[];
    supportingScalarAssignments: string[];
  }[];
};

const SOURCE_DEFINITION_BLOCKERS = new Set([
  "missing-expression",
  "swapped-component-definitions",
  "extension-definition-mismatch",
]);

const NO_TOKEN_SYSTEM_TYPES = new Set([
  "boolean",
  "uri",
  "url",
  "oid",
  "uuid",
  "canonical",
  "ContactPoint",
]);

const DIRECT_DATATYPES = new Map<string, readonly string[]>([
  ["string", ["string"]],
  ["token", ["boolean", "code", "Coding", "CodeableConcept", "Identifier"]],
  ["reference", ["Reference"]],
  ["date", ["date", "dateTime", "instant", "Period"]],
  ["number", ["integer", "decimal", "positiveInt", "unsignedInt"]],
  ["uri", ["uri", "url"]],
]);

// Backfilled domain evidence for installed assignments verified on populated PG16 suites.
const INSTALLED_TYPE_EVIDENCE: Record<string, { evidence: string[]; trackerIds: string[] }> = {
  Appointment: {
    evidence: ["src/engine/search/calendar-provenance.test.ts"],
    trackerIds: ["R4-107"],
  },
  Basic: {
    evidence: ["src/engine/search/catalog-params.test.ts"],
    trackerIds: ["R4-109"],
  },
  Communication: {
    evidence: ["src/engine/search/comm-doc-params.test.ts"],
    trackerIds: ["R4-106"],
  },
  Composition: {
    evidence: ["src/engine/search/history-params.test.ts"],
    trackerIds: ["R4-105"],
  },
  Device: {
    evidence: ["src/engine/search/catalog-params.test.ts"],
    trackerIds: ["R4-109"],
  },
  DocumentReference: {
    evidence: ["src/engine/search/comm-doc-params.test.ts"],
    trackerIds: ["R4-106"],
  },
  Group: {
    evidence: ["src/engine/generations/repetitions.test.ts"],
    trackerIds: ["R4-104"],
  },
  Library: {
    evidence: ["src/engine/search/catalog-params.test.ts"],
    trackerIds: ["R4-109"],
  },
  List: {
    evidence: ["src/engine/search/catalog-params.test.ts", "src/engine/search/list.test.ts"],
    trackerIds: ["R4-109", "R4-212"],
  },
  MeasureReport: {
    evidence: ["src/engine/search/catalog-params.test.ts"],
    trackerIds: ["R4-109"],
  },
  Organization: {
    evidence: ["src/engine/search/directory.test.ts"],
    trackerIds: ["R4-101"],
  },
  Practitioner: {
    evidence: ["src/engine/search/directory.test.ts", "src/engine/search/person-visibility.test.ts"],
    trackerIds: ["R4-103"],
  },
  PractitionerRole: {
    evidence: ["src/engine/search/directory.test.ts"],
    trackerIds: ["R4-102"],
  },
  Provenance: {
    evidence: ["src/engine/search/calendar-provenance.test.ts"],
    trackerIds: ["R4-107"],
  },
  Questionnaire: {
    evidence: ["src/engine/search/forms-params.test.ts"],
    trackerIds: ["R4-108"],
  },
  QuestionnaireResponse: {
    evidence: ["src/engine/search/forms-params.test.ts"],
    trackerIds: ["R4-108"],
  },
  Subscription: {
    evidence: ["src/engine/search/catalog-params.test.ts"],
    trackerIds: ["R4-109"],
  },
  Task: {
    evidence: ["src/engine/search/history-params.test.ts"],
    trackerIds: ["R4-105"],
  },
};

const INSTALLED_KEY_EXTRAS: Record<string, { evidence?: string[]; trackerIds?: string[] }> = {
  "Resource._id": {
    evidence: ["src/engine/search/system-search.test.ts", "src/engine/metadata/index.test.ts"],
    trackerIds: ["R4-214"],
  },
  "Resource._lastUpdated": {
    evidence: ["src/engine/search/system-search.test.ts", "src/engine/search/date.test.ts", "src/engine/search/approx-containment.test.ts"],
    trackerIds: ["R4-208", "R4-214"],
  },
  "Resource._profile": {
    evidence: ["src/engine/search/system-search.test.ts", "src/engine/search/canonical.test.ts"],
    trackerIds: ["R4-207", "R4-214"],
  },
  "Resource._security": {
    evidence: ["src/engine/search/system-search.test.ts", "src/engine/search/presence.test.ts", "src/engine/search/modifiers.test.ts"],
    trackerIds: ["R4-001", "R4-203", "R4-214"],
  },
  "Resource._source": {
    evidence: ["src/engine/search/system-search.test.ts", "src/engine/search/uri-hierarchy.test.ts"],
    trackerIds: ["R4-206", "R4-214"],
  },
  "Resource._tag": {
    evidence: ["src/engine/search/system-search.test.ts", "src/engine/search/presence.test.ts", "src/engine/search/modifiers.test.ts"],
    trackerIds: ["R4-001", "R4-203", "R4-214"],
  },
  "Group.characteristic": {
    trackerIds: ["R4-211", "R4-304"],
  },
  "Group.value": {
    trackerIds: ["R4-211", "R4-304"],
  },
  "Group.characteristic-value": {
    evidence: ["src/engine/search/composite.test.ts", "scripts/engine-composite-fixture.ts"],
    trackerIds: ["R4-211", "R4-304"],
  },
  "DocumentReference.relation": {
    evidence: ["src/engine/generations/repetitions.test.ts"],
    trackerIds: ["R4-304"],
  },
  "DocumentReference.relatesto": {
    evidence: ["src/engine/generations/repetitions.test.ts"],
    trackerIds: ["R4-304"],
  },
  "Library.url": {
    evidence: ["src/engine/search/canonical.test.ts"],
    trackerIds: ["R4-207"],
  },
  "Library.version": {
    evidence: ["src/engine/search/canonical.test.ts"],
    trackerIds: ["R4-207"],
  },
  "Questionnaire.url": {
    evidence: ["src/engine/search/canonical.test.ts"],
    trackerIds: ["R4-207"],
  },
  "Questionnaire.version": {
    evidence: ["src/engine/search/canonical.test.ts"],
    trackerIds: ["R4-207"],
  },
  "QuestionnaireResponse.questionnaire": {
    evidence: ["src/engine/search/canonical.test.ts"],
    trackerIds: ["R4-207"],
  },
  "Practitioner.identifier": {
    evidence: ["src/engine/search/presence.test.ts", "src/engine/search/modifiers.test.ts"],
    trackerIds: ["R4-001", "R4-202"],
  },
  "PractitionerRole.date": {
    evidence: ["src/engine/search/date.test.ts"],
    trackerIds: ["R4-210"],
  },
  "Task.status": {
    evidence: ["src/engine/search/terminology.test.ts", "src/engine/search/terminology-compose.test.ts"],
    trackerIds: ["R4-204", "R4-205", "R4-303"],
  },
  "Task.code": {
    evidence: ["src/engine/search/presence.test.ts", "src/engine/search/modifiers.test.ts", "src/engine/search/terminology.test.ts"],
    trackerIds: ["R4-001", "R4-203", "R4-204", "R4-205"],
  },
  "Task.owner": {
    evidence: ["src/engine/search/includes.test.ts", "src/engine/search/modifiers.test.ts"],
    trackerIds: ["R4-002", "R4-003", "R4-201"],
  },
};

const CONTEXT_USE_TYPES = [
  "ActivityDefinition",
  "CapabilityStatement",
  "ChargeItemDefinition",
  "CodeSystem",
  "CompartmentDefinition",
  "ConceptMap",
  "EffectEvidenceSynthesis",
  "EventDefinition",
  "Evidence",
  "EvidenceVariable",
  "ExampleScenario",
  "GraphDefinition",
  "ImplementationGuide",
  "Library",
  "Measure",
  "MessageDefinition",
  "NamingSystem",
  "OperationDefinition",
  "PlanDefinition",
  "Questionnaire",
  "ResearchDefinition",
  "ResearchElementDefinition",
  "RiskEvidenceSynthesis",
  "SearchParameter",
  "StructureDefinition",
  "StructureMap",
  "TerminologyCapabilities",
  "TestScript",
  "ValueSet",
] as const;

type LocalCandidateBuildSpec = {
  id: string;
  evidence: readonly string[];
  trackerIds: readonly string[];
  demonstratedAssignments: readonly string[];
  partialAssignments: readonly string[];
  supportingScalarAssignments: readonly string[];
};

// Checked-in local candidate PG16 builds. Only assignments verified with
// populated positive match, visible nonmatch AND hidden-grant (RLS) assertions
// are listed in demonstratedAssignments; partial and supporting assignments
// remain "candidate" with explicit untested gaps.
const LOCAL_CANDIDATE_BUILDS: readonly LocalCandidateBuildSpec[] = [
  {
    id: "candidate-profiles",
    evidence: [
      "src/engine/metadata/config.test.ts",
      "src/engine/metadata/profile.test.ts",
      "scripts/engine-profile-fixture.ts",
      "src/engine/search/cross-cutting.test.ts",
      "src/engine/search/combined-upgrade.test.ts",
      "scripts/engine-q8-fixture.ts",
    ],
    trackerIds: ["R4-109", "R4-605"],
    demonstratedAssignments: [
      "Device.manufacturer",
      "Device.patient",
      "Observation.code-value-concept",
      "Patient.birthdate",
      "Patient.deceased",
      "Patient.name",
    ],
    partialAssignments: ["Patient.gender", "Patient.telecom"],
    supportingScalarAssignments: ["Observation.code", "Observation.value-concept"],
  },
  {
    id: "candidate-clinical",
    evidence: [
      "src/engine/search/clinical-extractors.test.ts",
      "scripts/engine-clinical-fixture.ts",
    ],
    trackerIds: ["R4-201", "R4-202", "R4-210"],
    demonstratedAssignments: [
      "Bundle.composition",
      "Condition.patient",
      "Consent.source-reference",
      "Encounter.patient",
      "Observation.patient",
      "Organization.address",
      "Patient.address",
      "Patient.email",
      "Practitioner.email",
      "RiskAssessment.probability",
    ],
    partialAssignments: [
      "Bundle.message",
      "Condition.abatement-date",
      "Condition.onset-date",
      "Encounter.date",
      "Encounter.practitioner",
      "Observation.combo-value-concept",
      "Observation.value-date",
      "Observation.value-string",
      "Patient.family",
      "Patient.gender",
      "Patient.identifier",
      "Patient.organization",
      "Patient.phone",
      "Patient.telecom",
      "Practitioner.address",
    ],
    supportingScalarAssignments: [],
  },
  {
    id: "candidate-quantity",
    evidence: [
      "src/engine/search/quantity.test.ts",
      "scripts/engine-quantity-fixture.ts",
    ],
    trackerIds: ["R4-209"],
    demonstratedAssignments: [
      "Condition.onset-age",
      "Encounter.length",
      "Library.context-quantity",
      "Questionnaire.context-quantity",
    ],
    partialAssignments: ["ChargeItem.quantity"],
    supportingScalarAssignments: [],
  },
  {
    id: "candidate-catalog-gaps",
    evidence: [
      "src/engine/search/catalog-gaps.test.ts",
      "scripts/engine-catalog-gaps-fixture.ts",
    ],
    trackerIds: ["R4-208", "R4-210"],
    demonstratedAssignments: [
      "CarePlan.activity-date",
      "DiagnosticReport.assessed-condition",
      "Immunization.date",
      "InsurancePlan.phonetic",
      "Location.near",
      "Observation.gene-identifier",
      "Organization.phonetic",
      "Patient.phonetic",
      "Person.phonetic",
      "Procedure.date",
    ],
    partialAssignments: [
      "ActivityDefinition.composed-of",
      "ConceptMap.source",
      "ConceptMap.source-uri",
      "InsurancePlan.name",
      "MessageHeader.event",
      "Patient.deceased",
      "Practitioner.phonetic",
      "RelatedPerson.phonetic",
    ],
    supportingScalarAssignments: [],
  },
  {
    id: "candidate-composites",
    evidence: [
      "src/engine/search/composite.test.ts",
      "scripts/engine-composite-fixture.ts",
    ],
    trackerIds: ["R4-211", "R4-304"],
    demonstratedAssignments: [
      ...CONTEXT_USE_TYPES.map((t) => `${t}.context-type-value`),
      "MolecularSequence.referenceseqid-variant-coordinate",
      "Observation.combo-code-value-concept",
      "Observation.component-code-value-concept",
    ],
    partialAssignments: [
      "MolecularSequence.chromosome-variant-coordinate",
      "MolecularSequence.chromosome-window-coordinate",
      "MolecularSequence.referenceseqid-window-coordinate",
      "Observation.code-value-concept",
      "Observation.code-value-date",
      "Observation.code-value-string",
    ],
    supportingScalarAssignments: [
      ...CONTEXT_USE_TYPES.flatMap((t) => [`${t}.context-type`, `${t}.context`]),
      "MolecularSequence.chromosome",
      "MolecularSequence.referenceseqid",
      "MolecularSequence.variant-end",
      "MolecularSequence.variant-start",
      "MolecularSequence.window-end",
      "MolecularSequence.window-start",
      "Observation.code",
      "Observation.combo-code",
      "Observation.combo-value-concept",
      "Observation.component-code",
      "Observation.component-value-concept",
      "Observation.value-concept",
      "Observation.value-date",
      "Observation.value-string",
    ],
  },
  {
    id: "candidate-quantity-composites",
    evidence: [
      "src/engine/search/quantity-composite.test.ts",
      "scripts/engine-quantity-composite-fixture.ts",
    ],
    trackerIds: ["R4-209", "R4-211", "R4-304"],
    demonstratedAssignments: [
      ...CONTEXT_USE_TYPES.map((t) => `${t}.context-type-quantity`),
      "Observation.code-value-quantity",
      "Observation.component-code-value-quantity",
    ],
    partialAssignments: [
      "Observation.combo-code-value-quantity",
      "Observation.combo-value-quantity",
      "Observation.component-value-quantity",
      "Observation.value-quantity",
    ],
    supportingScalarAssignments: [
      ...CONTEXT_USE_TYPES.flatMap((t) => [`${t}.context-type`, `${t}.context-quantity`]),
      "Observation.code",
      "Observation.combo-code",
      "Observation.component-code",
    ],
  },
];

const PRACTITIONER_CONTACT_CODES = new Set([
  "address",
  "address-city",
  "address-country",
  "address-postalcode",
  "address-state",
  "address-use",
  "email",
  "phone",
  "telecom",
]);

function uniqueSorted(items: Iterable<string>): string[] {
  return [...new Set(items)].sort();
}

function classifyDeferredSelector(
  sp: Definition,
  base: string,
  supported: ReadonlySet<string>,
  source: readonly Definition[]
): DeferredSelector {
  const key = base + "." + sp.code;
  try {
    additions({ include: [key] }, supported, source);
    return "direct-path";
  } catch {
    const expr = sp.expression ?? "";
    if (sp.type === "composite") return "outside-direct:composite";
    if (!expr.startsWith(base + ".")) return "outside-direct:union-or-non-base-root";
    if (!/^\w+(\.\w+)+$/.test(expr)) return "outside-direct:complex-fhirpath";
    const types = expressionTypes(expr, base);
    if (!types.length || !types.every((t) => DIRECT_DATATYPES.get(sp.type)?.includes(t))) {
      return "outside-direct:non-direct-datatype";
    }
    return "outside-direct:complex-fhirpath";
  }
}

function hasVersionParam(base: string, source: readonly Definition[]): boolean {
  return source.some(
    (d) => d.code === "version" && d.type === "token" && d.base?.includes(base)
  );
}

export function deriveModifiersAndLimits(
  sp: Definition,
  base: string,
  sourceTypes: readonly string[],
  disposition: string,
  source: readonly Definition[]
): { modifiers: string[]; limits: string[] } {
  const expr = sp.expression ?? "";
  if (disposition === "special:narrative") {
    return {
      modifiers: [],
      limits: ["narrative-types-only-143-of-146", "simple-words-and-quoted-phrases-no-ranking"],
    };
  }
  if (disposition === "special:communication-only") {
    return {
      modifiers: [],
      limits: ["communication-only-1-of-146", "excludes-base64-and-sealed-calendar-extensions"],
    };
  }
  if (disposition === "special:expression") {
    return {
      modifiers: [],
      limits: [
        "max-8192-utf16-code-units",
        "max-127-operators",
        "max-16-nesting-depth",
        "portable-profile-via-Prefer-filter-profile=r4",
      ],
    };
  }

  const isCanonical = sourceTypes.length > 0 && sourceTypes.every((t) => t === "canonical");
  const isCanonicalRef =
    sp.type === "reference" &&
    sourceTypes.length > 0 &&
    sourceTypes.every((t) => t === "canonical" || t === "uri");
  const isCanonicalDef = sp.type === "uri" && sp.code === "url" && hasVersionParam(base, source);
  const noTokenSys =
    sp.type === "token" &&
    ((base === "Patient" && sp.code === "deceased") ||
      (sourceTypes.length > 0 && sourceTypes.every((t) => NO_TOKEN_SYSTEM_TYPES.has(t))));

  if (disposition.startsWith("blocked:")) {
    const reason = disposition.slice("blocked:".length);
    const limits: string[] = [reason];
    if (sp.type === "composite") limits.push("no-modifiers", "no-sort", "no-filter");
    if (noTokenSys) limits.push("no-pipe-system-syntax");
    return { modifiers: [], limits };
  }

  if (sp.type === "composite") {
    const limits = [
      "no-modifiers",
      "no-sort",
      "no-filter",
      "same-repetition-correlation",
      "requires-installed-components",
    ];
    limits.push(
      base === "Group" && sp.code === "characteristic-value"
        ? "ordinary-repetition-terms"
        : "complete-repetitions-only"
    );
    return { modifiers: [], limits };
  }

  const modifiers: string[] = [":missing"];
  const limits: string[] = [];

  switch (sp.type) {
    case "token": {
      modifiers.push(":not");
      const isId = sourceTypes.includes("Identifier");
      const hasText = sourceTypes.some(
        (t) => t === "CodeableConcept" || t === "Coding" || t === "Identifier"
      );
      const hasTerm =
        (base === "Task" && sp.code === "status") ||
        (sourceTypes.length > 0 &&
          sourceTypes.every((t) => t === "Coding" || t === "CodeableConcept"));
      if (isId) modifiers.push(":of-type");
      if (hasText) modifiers.push(":text");
      if (hasTerm) modifiers.push(":in", ":not-in", ":above", ":below");

      if (base === "Resource" && sp.code === "_id") {
        limits.push("case-sensitive-logical-id", "empty-system-only");
      } else {
        limits.push("case-sensitive-token-policy-v1");
        if (noTokenSys) limits.push("no-pipe-system-syntax");
        if (base === "Subscription" && sp.code === "contact") {
          limits.push("unqualified-contactpoint-value-only");
        }
        if (hasTerm) limits.push("local-terminology-only-50k-member-8mib-budget");
      }
      break;
    }
    case "string": {
      modifiers.push(":exact", ":contains");
      if (sp.code === "phonetic") {
        limits.push(
          "metaphone-code-prefix-default",
          "exact-matches-metaphone-code-not-original-spelling",
          "contains-matches-metaphone-substring",
          "accent-and-apostrophe-folded"
        );
      } else {
        limits.push("case-accent-folded-prefix-default", "exact-preserves-original");
      }
      break;
    }
    case "reference": {
      modifiers.push(":not");
      if (isCanonicalRef) {
        modifiers.push(":below");
        limits.push("canonical-url-version-fragment", "no-remote-resolution");
      } else {
        modifiers.push(":identifier", ":<Type>");
        limits.push(
          "local-target-visibility-required",
          "no-remote-resolution",
          "bare-id-ambiguity-rejected"
        );
        if (/\bresolve\s*\(/.test(expr)) {
          limits.push("literal-contained-or-declared-type-only");
        }
      }
      break;
    }
    case "uri": {
      modifiers.push(":below");
      if (!isCanonical) modifiers.push(":above");
      if (isCanonical) {
        limits.push("canonical-url-version-fragment", "below-matches-versions-only");
      } else if (isCanonicalDef) {
        limits.push("canonical-definition-version-matching", "hierarchical-url-segment-boundaries");
      } else {
        limits.push("literal-uri", "hierarchical-url-segment-boundaries");
      }
      break;
    }
    case "date": {
      limits.push(
        "prefixes:eq,ne,gt,ge,lt,le,sa,eb,ap",
        "microsecond-rounding",
        "utc-default-for-partial-dates"
      );
      if (sourceTypes.includes("Period") || sourceTypes.includes("Timing")) {
        limits.push("interval-bounds-no-recurrence-expansion");
      }
      if (base === "Provenance" && sp.code === "when") {
        limits.push("occurredDateTime-branch-only");
      }
      break;
    }
    case "number": {
      limits.push("prefixes:eq,ne,gt,ge,lt,le,ap", "precision-interval-equality");
      break;
    }
    case "quantity": {
      limits.push(
        "prefixes:eq,ne,gt,ge,lt,le,sa,eb,ap",
        "ucum-40-codes-8-dimensions-canonical",
        "affine-pre-offset-ap",
        "literal-fallback-for-unmapped-ucum",
        "precision-interval-equality"
      );
      if (sourceTypes.includes("SampledData")) {
        limits.push("sampled-data-choice-skipped");
      }
      break;
    }
    case "special": {
      if (sp.code === "near") {
        limits.push(
          "no-sort",
          "wgs84-haversine-default-10km",
          "supported-units:km,m,cm,[mi_us],mi,[nmi_i],[ft_i],[yd_i]",
          "pipe-lat-lon-distance-units"
        );
      }
      break;
    }
  }

  return { modifiers, limits };
}

function deriveDependencies(
  sp: Definition,
  base: string,
  byUrl: Map<string, Definition>,
  source: readonly Definition[]
): string[] {
  const deps: string[] = [];
  if (base === "DomainResource" && sp.code === "_text") {
    deps.push("DomainResource.text");
  } else if (base === "Resource" && sp.code === "_content") {
    deps.push("Communication");
  }
  if (sp.type === "composite" && sp.component?.length) {
    for (const c of sp.component) {
      const def = byUrl.get(c.definition);
      if (def && def.base?.includes(base)) deps.push(base + "." + def.code);
      else deps.push(c.definition);
    }
  }
  if (sp.type === "uri" && sp.code === "url" && hasVersionParam(base, source)) {
    deps.push(base + ".version");
  }
  return deps;
}

export function buildCapabilityReport(params: {
  source: readonly Definition[];
  supported: ReadonlySet<string>;
  dispositions: ReadonlyMap<string, string>;
  r4SourceHash: string;
  r4Sha256: string;
}): {
  serving: ServingState;
  summary: InventorySummary;
  unbound: UnboundReport[];
  assignments: AssignmentReport[];
} {
  const { source, supported, dispositions, r4SourceHash, r4Sha256 } = params;
  const byUrl = new Map(source.map((sp) => [sp.url, sp]));
  const concreteTypes = wire.resources;
  const narrativeTypes = concreteTypes.filter((t) =>
    Object.hasOwn(wire.shapes[t as keyof typeof wire.shapes], "text")
  );

  const unbound: UnboundReport[] = [];
  const assignmentsList: AssignmentReport[] = [];

  let multiBaseDefs = 0;
  let installedCount = 0;
  let specialCount = 0;
  let deferredCount = 0;
  let blockedCount = 0;
  let directPathAccepted = 0;
  let outsideDirectSelector = 0;
  const outsideBreakdown = {
    composite: 0,
    "union-or-non-base-root": 0,
    "complex-fhirpath": 0,
    "non-direct-datatype": 0,
  };
  const byCapability: Record<CapabilityStatus, number> = {
    demonstrated: 0,
    candidate: 0,
    gap: 0,
    "source-definition": 0,
  };
  const byBlocker: Record<string, number> = {};
  const byOmission: Record<OmissionClass, number> = {
    choice: 0,
    unverified: 0,
    blocked: 0,
  };
  let advertisedCount = 0;
  let notAdvertisedCount = 0;

  const candidateDemoMap = new Map<string, LocalCandidateBuildSpec[]>();
  const candidatePartialMap = new Map<string, LocalCandidateBuildSpec[]>();
  const candidateSupportingMap = new Map<string, LocalCandidateBuildSpec[]>();
  for (const build of LOCAL_CANDIDATE_BUILDS) {
    for (const k of build.demonstratedAssignments) {
      const list = candidateDemoMap.get(k) ?? [];
      list.push(build);
      candidateDemoMap.set(k, list);
    }
    for (const k of build.partialAssignments) {
      const list = candidatePartialMap.get(k) ?? [];
      list.push(build);
      candidatePartialMap.set(k, list);
    }
    for (const k of build.supportingScalarAssignments) {
      const list = candidateSupportingMap.get(k) ?? [];
      list.push(build);
      candidateSupportingMap.set(k, list);
    }
  }

  for (const sp of source) {
    const bases = sp.base ?? [];
    if (!bases.length) {
      unbound.push({
        url: sp.url,
        code: sp.code,
        type: sp.type,
        ...(sp.expression ? { expression: sp.expression } : {}),
        reason: "missing-base",
        capability: {
          status: "source-definition",
          type: sp.type,
          reason: sp.expression ? "missing-base" : "missing-base-and-expression",
          evidence: ["src/engine/metadata/inventory.test.ts"],
          untested: ["no-declared-base-in-r4-package"],
        },
        configuration: {
          profiles: [],
          dependencies: [],
          omission: "blocked",
        },
        serving: {
          defaultBuild: "not-advertised",
          inheritedAcross: 0,
          stage: "unintegrated",
          deployment: "untracked-in-source",
        },
      });
      continue;
    }

    const multiBase = bases.length > 1;
    if (multiBase) multiBaseDefs++;

    for (const base of bases) {
      const key = base + "." + sp.code;
      const disposition = dispositions.get(key);
      if (!disposition) throw Error("Missing disposition for " + key);
      const sourceTypes = sp.expression ? [...expressionTypes(sp.expression, base)] : [];
      const { modifiers, limits } = deriveModifiersAndLimits(
        sp,
        base,
        sourceTypes,
        disposition,
        source
      );
      const dependencies = deriveDependencies(sp, base, byUrl, source);

      let status: CapabilityStatus;
      let selector: DeferredSelector | undefined;
      let reason: string | undefined;
      const evidence = new Set<string>();
      const trackerIds = new Set<string>();
      let untested: string[] | undefined;
      let profiles: string[] = [];
      let alternativeProfiles: string[] | undefined;
      let special: string | undefined;
      let omission: OmissionClass | undefined;
      let policyNote: string | undefined;
      let defaultBuild: "advertised" | "not-advertised";
      let inheritedAcross = 0;
      let stage: IntegrationStage;

      if (disposition === "installed") {
        installedCount++;
        status = "demonstrated";
        profiles = ["stoke"];
        defaultBuild = "advertised";
        stage = "workspace-integrated";
        evidence.add("src/engine/search/capability-inventory.test.ts");
        trackerIds.add("R4-604");
        if (base === "Resource") {
          inheritedAcross = concreteTypes.length;
        }
        const typeEv = INSTALLED_TYPE_EVIDENCE[base];
        if (typeEv) {
          for (const e of typeEv.evidence) evidence.add(e);
          for (const t of typeEv.trackerIds) trackerIds.add(t);
        }
        const keyExtra = INSTALLED_KEY_EXTRAS[key];
        if (keyExtra?.evidence) {
          for (const e of keyExtra.evidence) evidence.add(e);
        }
        if (keyExtra?.trackerIds) {
          for (const t of keyExtra.trackerIds) trackerIds.add(t);
        }
      } else if (disposition.startsWith("special:")) {
        specialCount++;
        status = "demonstrated";
        special = disposition.slice("special:".length);
        defaultBuild = "advertised";
        stage = "workspace-integrated";
        evidence.add("src/engine/search/capability-inventory.test.ts");
        trackerIds.add("R4-604");
        if (key === "DomainResource._text") {
          inheritedAcross = narrativeTypes.length;
          evidence.add("src/engine/search/full-text.test.ts");
          trackerIds.add("R4-402");
        } else if (key === "Resource._content") {
          inheritedAcross = 1;
          evidence.add("src/engine/search/full-text.test.ts");
          trackerIds.add("R4-401");
        } else if (key === "Resource._filter") {
          inheritedAcross = concreteTypes.length;
          for (const f of [
            "src/engine/search/filter-profile.test.ts",
            "src/engine/search/filter-namespaces.test.ts",
            "src/engine/search/filter-string-order.test.ts",
            "src/engine/search/approx-containment.test.ts",
            "src/engine/search/equivalence.test.ts",
          ]) {
            evidence.add(f);
          }
          for (const t of ["R4-301", "R4-302", "R4-303", "R4-304", "R4-305", "R4-306", "R4-307"]) {
            trackerIds.add(t);
          }
        }
      } else if (disposition === "deferred") {
        deferredCount++;
        selector = classifyDeferredSelector(sp, base, supported, source);
        if (selector === "direct-path") {
          directPathAccepted++;
        } else {
          outsideDirectSelector++;
          const sub = selector.slice("outside-direct:".length) as keyof typeof outsideBreakdown;
          outsideBreakdown[sub]++;
        }
        defaultBuild = "not-advertised";

        const demoBuilds = candidateDemoMap.get(key) ?? [];
        const partialBuilds = candidatePartialMap.get(key) ?? [];
        const supportingBuilds = candidateSupportingMap.get(key) ?? [];
        for (const build of [...demoBuilds, ...partialBuilds, ...supportingBuilds]) {
          for (const e of build.evidence) evidence.add(e);
          for (const t of build.trackerIds) trackerIds.add(t);
        }

        if (demoBuilds.length > 0) {
          status = "demonstrated";
          alternativeProfiles = uniqueSorted(demoBuilds.map((b) => b.id));
          omission = "choice";
          stage = "local-candidate";
        } else if (partialBuilds.length > 0) {
          status = "candidate";
          reason = "partial-candidate-evidence";
          untested = ["hidden-grant-visibility"];
          omission = "unverified";
          stage = "local-candidate";
        } else if (supportingBuilds.length > 0) {
          status = "candidate";
          reason = "installed-only-as-composite-dependency";
          untested = [
            "standalone-scalar-populated-match",
            "visible-nonmatch",
            "hidden-grant-visibility",
          ];
          omission = "unverified";
          stage = "local-candidate";
        } else {
          status = "candidate";
          reason =
            selector === "direct-path"
              ? "unverified-populated-matching"
              : "needs-investigation-outside-direct-selector";
          untested = ["populated-match", "visible-nonmatch", "hidden-grant-visibility"];
          omission = "unverified";
          stage = "unintegrated";
          if (sp.type === "composite") {
            trackerIds.add("R4-211");
            trackerIds.add("R4-304");
          }
        }
      } else {
        blockedCount++;
        const blockerReason = disposition.slice("blocked:".length);
        byBlocker[blockerReason] = (byBlocker[blockerReason] ?? 0) + 1;
        reason = blockerReason;
        defaultBuild = "not-advertised";
        omission = "blocked";
        stage = "unintegrated";
        if (SOURCE_DEFINITION_BLOCKERS.has(blockerReason)) {
          status = "source-definition";
          if (blockerReason === "swapped-component-definitions") {
            evidence.add("src/engine/metadata/inventory.test.ts");
            untested = ["compatibility-decision-pending"];
            trackerIds.add("R4-211");
            trackerIds.add("R4-304");
          } else if (blockerReason === "extension-definition-mismatch") {
            evidence.add("src/engine/search/catalog-gaps.test.ts");
            untested = ["extension-definition-mismatched-in-r4-package"];
          } else {
            untested = ["source-expression-missing-in-r4-package"];
          }
        } else {
          status = "gap";
          untested = ["populated-match", "visible-nonmatch", "hidden-grant-visibility"];
          if (
            blockerReason === "unsupported-quantity-type" ||
            blockerReason === "composite-component-unsupported"
          ) {
            trackerIds.add("R4-209");
            if (sp.type === "composite") trackerIds.add("R4-211");
          }
        }
      }

      if (base === "Practitioner" && PRACTITIONER_CONTACT_CODES.has(sp.code)) {
        trackerIds.add("R4-103");
        policyNote = "R4-103 accepted limit: preview contact search intentionally disabled";
      }

      byCapability[status]++;
      if (omission) byOmission[omission]++;
      if (defaultBuild === "advertised") advertisedCount++;
      else notAdvertisedCount++;

      assignmentsList.push({
        url: sp.url,
        base,
        code: sp.code,
        multiBase,
        disposition,
        capability: {
          status,
          type: sp.type,
          sourceTypes,
          modifiers,
          limits,
          ...(selector ? { selector } : {}),
          ...(reason ? { reason } : {}),
          evidence: uniqueSorted(evidence),
          ...(untested ? { untested } : {}),
          ...(trackerIds.size ? { trackerIds: uniqueSorted(trackerIds) } : {}),
        },
        configuration: {
          profiles,
          ...(alternativeProfiles ? { alternativeProfiles } : {}),
          ...(special ? { special } : {}),
          dependencies,
          ...(omission ? { omission } : {}),
          ...(policyNote ? { policyNote } : {}),
        },
        serving: {
          defaultBuild,
          inheritedAcross,
          stage,
          deployment: "untracked-in-source",
        },
      });
    }
  }

  assignmentsList.sort((a, b) =>
    a.base.localeCompare(b.base) || a.code.localeCompare(b.code) || a.url.localeCompare(b.url)
  );
  unbound.sort((a, b) => a.url.localeCompare(b.url));

  const installedResourceCommon = [...supported].filter((k) => k.startsWith("Resource.")).length;
  const installedTypeSpecific = installedCount - installedResourceCommon;
  const inheritedResourceCommon = installedResourceCommon * concreteTypes.length;
  const inheritedNarrativeText = narrativeTypes.length;
  const inheritedFilter = concreteTypes.length;
  const inheritedCommunicationContent = 1;
  const inheritedTotal =
    inheritedResourceCommon +
    inheritedNarrativeText +
    inheritedFilter +
    inheritedCommunicationContent;
  const stokeCustomIndexed = SEARCH_PARAMS.length + 1; // +1 for actionState
  const stokeSpecialText = 2; // Communication.payload-text, Task.issue-discovery
  const advertisedConcreteTotal =
    installedTypeSpecific + inheritedTotal + stokeCustomIndexed + stokeSpecialText;

  const sortedByBlocker = Object.fromEntries(
    Object.entries(byBlocker).sort(([a], [b]) => a.localeCompare(b))
  );

  const summary: InventorySummary = {
    definitions: {
      total: source.length,
      bound: source.length - unbound.length,
      unbound: unbound.length,
      multiBase: multiBaseDefs,
    },
    assignments: {
      total: assignmentsList.length,
      byDisposition: {
        installed: installedCount,
        special: specialCount,
        deferred: deferredCount,
        blocked: blockedCount,
      },
      deferredRouting: {
        directPathAccepted,
        outsideDirectSelector,
        outsideDirectBreakdown: outsideBreakdown,
      },
      byCapability,
      byBlocker: sortedByBlocker,
      byOmission,
      byServing: {
        advertised: advertisedCount,
        "not-advertised": notAdvertisedCount,
      },
    },
    inherited: {
      resourceCommon: inheritedResourceCommon,
      narrativeText: inheritedNarrativeText,
      filter: inheritedFilter,
      communicationContent: inheritedCommunicationContent,
      total: inheritedTotal,
    },
  };

  const serving: ServingState = {
    defaultBuild: {
      profile: "stoke",
      r4SourceHash,
      r4Sha256,
      stage: "workspace-integrated",
      deployment: "untracked-in-source",
      declared: {
        installed: installedCount,
        installedResourceCommon,
        installedTypeSpecific,
        special: specialCount,
      },
      inheritedConcrete: {
        resourceCommon: inheritedResourceCommon,
        narrativeText: inheritedNarrativeText,
        filter: inheritedFilter,
        communicationContent: inheritedCommunicationContent,
        total: inheritedTotal,
      },
      stokeCustom: {
        indexed: stokeCustomIndexed,
        specialText: stokeSpecialText,
      },
      advertisedConcreteTotal,
    },
    localCandidateBuilds: LOCAL_CANDIDATE_BUILDS.map((build) => ({
      id: build.id,
      stage: "local-candidate" as const,
      deployment: "none" as const,
      evidence: [...build.evidence].sort(),
      demonstratedAssignments: [...build.demonstratedAssignments].sort(),
      partialAssignments: [...build.partialAssignments].sort(),
      supportingScalarAssignments: [...build.supportingScalarAssignments].sort(),
    })),
  };

  return { serving, summary, unbound, assignments: assignmentsList };
}

export function formatMarkdownReport(
  pkg: string,
  report: {
    serving: ServingState;
    summary: InventorySummary;
    unbound: UnboundReport[];
    assignments: AssignmentReport[];
  }
): string {
  const { serving, summary, unbound } = report;
  const s = summary.assignments;
  const d = summary.definitions;
  const lines: string[] = [
    `# R4 Search Capability Report (${pkg})`,
    "",
    "## Reconciled Counts",
    "",
    `- **Definitions:** ${d.total} total (${d.bound} bound, ${d.unbound} unbound listed separately, ${d.multiBase} multi-base definitions)`,
    `- **Declared \`(url, base, code)\` assignments:** ${s.total} total`,
    `  - Routing disposition: ${s.byDisposition.installed} installed, ${s.byDisposition.special} special, ${s.byDisposition.deferred} deferred (${s.deferredRouting.directPathAccepted} direct-path accepted + ${s.deferredRouting.outsideDirectSelector} outside direct selector), ${s.byDisposition.blocked} blocked`,
    `  - Engine capability: ${s.byCapability.demonstrated} demonstrated, ${s.byCapability.candidate} unverified candidates, ${s.byCapability.gap} implementation gaps, ${s.byCapability["source-definition"]} source definition problems`,
    `  - Configuration omissions (non-default): ${s.byOmission.choice} choice (working alternative exists), ${s.byOmission.unverified} unverified, ${s.byOmission.blocked} blocked`,
    `  - Serving state (declared): ${s.byServing.advertised} advertised on default build, ${s.byServing["not-advertised"]} not advertised`,
    `- **Inherited concrete pairs (counted separately from declared assignments):** ${summary.inherited.total} (${summary.inherited.resourceCommon} Resource common + ${summary.inherited.filter} \`_filter\` + ${summary.inherited.narrativeText} \`_text\` + ${summary.inherited.communicationContent} \`_content\`)`,
    `- **Default build advertised concrete searches:** ${serving.defaultBuild.advertisedConcreteTotal} (${serving.defaultBuild.declared.installedTypeSpecific} type-specific core + ${summary.inherited.total} inherited + ${serving.defaultBuild.stokeCustom.indexed} Stoke custom + ${serving.defaultBuild.stokeCustom.specialText} Stoke special text; stage=\`${serving.defaultBuild.stage}\`, deployment=\`${serving.defaultBuild.deployment}\`, \`r4.json\` SHA-256=\`${serving.defaultBuild.r4Sha256.slice(0, 16)}\`)`,
    "",
    "## Deferred Outside Direct-Path Selector",
    "",
    "| Category | Count |",
    "| --- | ---: |",
    ...Object.entries(s.deferredRouting.outsideDirectBreakdown).map(
      ([k, v]) => `| \`${k}\` | ${v} |`
    ),
    "",
    "## Recorded Blockers",
    "",
    "| Blocker | Capability Class | Count |",
    "| --- | --- | ---: |",
    ...Object.entries(s.byBlocker).map(([k, v]) => {
      const cls = SOURCE_DEFINITION_BLOCKERS.has(k) ? "source-definition" : "gap";
      return `| \`${k}\` | \`${cls}\` | ${v} |`;
    }),
    "",
    `## Unbound Package Definitions (${unbound.length})`,
    "",
    "| Canonical URL | Code | Type | Reason |",
    "| --- | --- | --- | --- |",
    ...unbound.map(
      (u) => `| \`${u.url}\` | \`${u.code}\` | \`${u.type}\` | \`${u.capability.reason}\` |`
    ),
    "",
  ];
  return lines.join("\n");
}
