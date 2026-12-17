// The family controls the canonical URL. Its versions are keyed by the
// actual question set. Only reviewed document types share a collection per version at site import.
import { hash } from "./source";

const known: Record<string, string> = {
  pubrequest: "Legacy publication request",
  InformativePubRequest: "Publication request",
  NormativePubRequest: "Publication request",
  STUPubRequest: "Publication request",
  STUUpdatePubRequest: "STU update publication request",
  STUExtensionRequest: "Publication extension request",
  InformativeExtensionRequest: "Publication extension request",
  ErrataRequest: "Errata request",
  UnballotedUpdateRequest: "Unballoted update request",
  recirculation: "Ballot recirculation",
  requestoutofballotcycle: "Out-of-cycle ballot request",
  myauditform: "Project scope statement history",
  sessions: "Connectathon session proposal",
  WGMTopicsForm: "Working group meeting topic",
  FHIRSurvey: "CMS workshop survey",
  rsvp: "Event RSVP",
  FASTListserv: "FAST mailing list",
  MemberInterestForm: "FAST membership interest",
  sponsorship: "Gravity sponsorship",
  adduser: "CodeX subscription",
  removeuser: "CodeX unsubscription",
  submitter: "Vocabulary maintenance registration",
  reviewer: "Vocabulary maintenance registration",
  LiaisonEntry: "Work group liaison",
  numbers: "Number assignment",
  templateNumbers: "Template numbering",
  HISTORY: "Number assignment history",
};

// Some source names ("form", "simple", even "FAQ") are used for unrelated jobs.
export function familyFor(name: string, keys: Set<string>) {
  const has = (...fields: string[]) => fields.every((x) => keys.has(x));
  let title = Object.hasOwn(known, name) ? known[name] : undefined;
  if (name === "form") {
    if (has("projectname", "projectid", "psslite")) title = "Project scope statement";
    else if (has("status", "justification", "sponsoringworkgroup", "approvaldate"))
      title = "Specification withdrawal";
    else if (has("ig", "publicationtype", "projectinsight")) title = "Publication readiness";
    else if (has("industry", "discussiontopic")) title = "C-CDA discussion registration";
    else if (has("membershipstatus", "reasonforinterest")) title = "Public health workgroup interest";
    else if (has("areaofinterest", "titlerole")) title = "BPM+ interest";
  }
  if (name === "simple") {
    if (has("Name", "email", "username")) title = "Da Vinci private access";
    if (has("problem", "success", "difficulty")) title = "Vulcan use case";
    if (has("problem", "success", "priority")) title = "FAST use case";
  }
  if (name === "FAQ" && has("question", "answer")) {
    if (has("tech", "internalcore")) title = "Tooling catalog";
    else if (has("category")) title = "PIE frequently asked questions";
  }
  if (name === "gconnect" && has("HL7name", "IHEname")) title = "HL7 and IHE project coordination";
  if (name === "gconnect" && has("actorrole", "email")) title = "Track participation";
  if (/^PEWconnect\d+$/.test(name) && has("fname", "email"))
    title = "Patient corrections track participation";
  if (!title) return { slug: "other-" + hash([name, [...keys].sort()]), title: name, review: true };
  return { slug: title.toLowerCase().replace(/[^a-z0-9]+/g, "-"), title, review: false };
}
