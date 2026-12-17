// HL7 Jira work_group code, tracker display, optional verified Confluence
// key and differing space name. A code identifies a workgroup independently
// of whether this workspace contains its space. No entry grants access.
const groups: [
  code: string,
  label: string,
  space?: string,
  spaceName?: string
][] = [
  [
    "au-core",
    "HL7 Australia AU Core",
    "HAAUCOREWG",
    "HL7 Australia — AU Core Work Group",
  ],
  [
    "au-ereq",
    "HL7 Australia AU eRequesting Work Group",
    "HAAUEREQWG",
    "HL7 Australia — AU eRequesting Work Group",
  ],
  ["au-fhir", "HL7 Australia FHIR", "HAFWG", "HL7 Australia — FHIR Work Group"],
  [
    "au-tsc",
    "HL7 Australia Technical Steering Committee",
    "HATSC",
    "HL7 Australia — Technical Steering Committee",
  ],
  ["brr", "Biomedical Research & Regulation", "BRR"],
  ["cbcc", "Community-Based Care and Privacy", "CBCP"],
  ["cdamg", "CDA Management Group", "CDA"],
  ["cds", "Clinical Decision Support", "CDS"],
  ["cg", "Clinical Genomics", "CGW"],
  ["cgit", "Conformance", "CONF"],
  ["cgp", "Cross-Group Projects", "CGP"],
  ["cic", "Clinical Interoperability Council", "CIC"],
  ["cimi", "Clinical Information Modeling Initiative", "CIMI"],
  ["cqi", "Clinical Quality Information", "CQIWC"],
  ["dev", "Devices", "HCD"],
  ["director", "HL7 Director"],
  ["ehr", "Electronic Health Records", "EHR"],
  ["eu", "HL7 Europe", "HEU"],
  ["fgb", "FHIR Governance Board"],
  ["fhir-i", "FHIR Infrastructure", "FHIRI"],
  ["fm", "Financial Management", "FM"],
  ["fmg", "FHIR Management Group", "FMG"],
  ["hsi", "Health Standards Integration"],
  ["hss", "Human & Social Services", "HSS"],
  ["hta", "HL7 Terminology Authority", "TA", "Terminology Authority"],
  ["ii", "Imaging Integration", "IMIN"],
  ["inm", "Infrastructure & Messaging", "INM"],
  ["its", "Implementable Technology Specifications", "ITS"],
  ["mnm", "Modeling & Methodology", "MNM"],
  ["oo", "Orders & Observations", "OO"],
  ["pa", "Patient Administration", "PA"],
  ["pc", "Patient Care", "PC"],
  ["pe", "Patient Empowerment", "PE"],
  ["pharm", "Pharmacy", "PHAR"],
  ["pher", "Public Health", "PHWG"],
  ["pie", "Payer/Provider Information Exchange", "ATT"],
  ["pubs", "Publishing", "PUB"],
  ["sd", "Structured Documents", "SD"],
  ["security", "Security", "SEC"],
  ["soa", "Services Oriented Architecture"],
  ["templates", "Templates"],
  ["tsmg", "Terminology Services Management Group", "TSMG"],
  ["us-realm", "US Realm Steering Committee"],
  ["vocab", "Terminology Infrastructure", "VOC"],
];

export const WORK_GROUPS: Record<string, string> = Object.fromEntries(
  groups.map(([code, label]) => [code, label])
);
export const workgroupSpaces = groups.flatMap(([code, label, key, name]) =>
  key ? [{ code, label, key, name: name ?? label }] : []
);

export const workgroupName = (s: string) =>
  s.trim().toLowerCase().replaceAll("&", " and ").replace(/\s+/g, " ");
