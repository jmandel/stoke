import { SYS_SPACE_KEY } from "../model";
import { WORK_GROUPS } from "../workflow/hl7";

// Checked against Jira work_group codes and Work Group changelog labels,
// then Confluence spaces and homepages. The codes and keys are independent.
// For example CG is Clinical Genomics, CGP is Cross-Group Projects, and
// PH is Helios, not the Public Health work group. Never guess from a prefix.
const keys: Record<string, string> = {
  "fhir-i": "FHIRI", fmg: "FMG", sd: "SD", cdamg: "CDA",
  fm: "FM", oo: "OO", pc: "PC", cds: "CDS", cqi: "CQIWC", pher: "PHWG",
  pa: "PA", cgp: "CGP", pharm: "PHAR", vocab: "VOC", brr: "BRR",
  eu: "HEU", security: "SEC", "au-fhir": "HAFWG", "au-core": "HAAUCOREWG",
  "au-tsc": "HATSC", "au-ereq": "HAAUEREQWG", cic: "CIC", inm: "INM",
  dev: "HCD", cg: "CGW", its: "ITS", ii: "IMIN", pe: "PE", mnm: "MNM",
  cbcc: "CBCP", pie: "ATT", cimi: "CIMI", ehr: "EHR", hss: "HSS",
  tsmg: "TSMG", cgit: "CONF", pubs: "PUB", hta: "TA",
};

// Names that differ between the Jira field and the Confluence space.
const spaceNames: Record<string, string> = {
  HAFWG: "HL7 Australia — FHIR Work Group",
  HAAUCOREWG: "HL7 Australia — AU Core Work Group",
  HATSC: "HL7 Australia — Technical Steering Committee",
  HAAUEREQWG: "HL7 Australia — AU eRequesting Work Group",
  TA: "Terminology Authority",
};

type Space = { id: string; name?: string; identifier?: { system?: string; value?: string }[] };
const normalized = (s: string) => s.trim().toLowerCase().replaceAll("&", "and").replace(/\s+/g, " ");

function matches(code:string, group:{id:string;name?:string}) {
  const key=keys[code];
  const expected=spaceNames[key] ?? WORK_GROUPS[code];
  return group.id==="cf-"+key.toLowerCase() && !!expected && normalized(group.name??"")===normalized(expected);
}

/** Search by the Jira field even when an older import assigned ownership to a catch-all Group. */
export function workGroupForSpace(group:{key:string;id:string;name:string}) {
  const code=Object.keys(keys).find(code=>keys[code]===group.key.toUpperCase() && matches(code,group));
  return code ? WORK_GROUPS[code] : undefined;
}

/** Only a unique, imported space with both the expected key and name may own an issue. */
export function jiraSpaceLookup<T extends Space>(groups: T[]) {
  const candidates = new Map<string, T[]>();
  for (const g of groups) {
    const key = g.identifier?.find(i => i.system === SYS_SPACE_KEY)?.value?.toUpperCase();
    if (key) candidates.set(key, [...(candidates.get(key) ?? []), g]);
  }
  const matched = new Map<string, T>();
  for (const [code, key] of Object.entries(keys)) {
    const spaces = candidates.get(key);
    if (spaces?.length !== 1) continue;
    const [g] = spaces;
    if (matches(code,g)) {
      matched.set(code, g);
    }
  }
  return (code?: string) => matched.get(code?.trim().toLowerCase() ?? "");
}
