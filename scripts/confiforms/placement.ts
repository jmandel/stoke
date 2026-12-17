import { DomUtils, parseDocument } from "htmlparser2";
import { hash, parsePage } from "./source";
import type { Row } from "./archive-r4";

// These are presentation suggestions only. All responses survive conversion.
// Don't reapply a decision if either record changed or another one appeared.
export type FormDecision = {
  page: number;
  name: string;
  // page/name are the original stable identity. An optional source points
  // to the current collector key after a reviewed move or rename.
  source?: { page: number; name: string };
  templateName?: string;
  reviewer?: string;
  fingerprint?: string;
  reason: string;
  preferredEntry?: string | null;
};
export function suggestion(rows: Row[], decision?: FormDecision) {
  if (decision?.preferredEntry === undefined) return;
  const { fingerprint, reason, preferredEntry } = decision;
  const digest = entryFingerprint(rows);
  if (fingerprint !== digest || (preferredEntry !== null && !rows.some((r) => r.id === preferredEntry)))
    return { reason: "review-again" };
  return { reason, preferredEntry };
}

export function entryFingerprint(rows: Row[]) {
  return hash(
    rows.map((r) => [r.id, r.created, Object.entries(r.answers).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0))]),
  );
}

const wrappers: Record<string, string[]> = {
  "publication-requests": ["pubrequest"],
  "pss-simple": ["form", "myauditform"],
  "specification-withdrawal": ["form"],
  "specification-withdrawl-2": ["form"],
  "specification-withdrawal-3": ["form"],
  "stu-publication-request": ["STUPubRequest"],
  "out-of-cycle-ballot-request": ["requestoutofballotcycle"],
  "stu-extension-request": ["STUExtensionRequest"],
  "informative-publication-request": ["InformativePubRequest"],
  "informative-extension-request": ["InformativeExtensionRequest"],
  "re-circulation-requests": ["recirculation"],
  "errata-request": ["ErrataRequest"],
  "initiate-unballoted-stu-request": ["UnballotedUpdateRequest"],
  "unballoted-stu-update-request": ["STUUpdatePubRequest"],
  "normative-publication-request": ["NormativePubRequest"],
};

// One placement can have several controls. A form definition isn't itself
// a submit button. Verify page version before using offsets against storage XML.
export function pageAnchors(page: string, version: number, xml: string) {
  const anchors: {
    name: string;
    cross: boolean;
    macro: string;
    start: number;
    end: number;
    id?: string;
    columns?: string[];
    target?: string[];
    mode: string;
  }[] = [];
  for (const node of DomUtils.findAll(
    (el) => ["ac:structured-macro", "ac:macro"].includes(el.name),
    parseDocument(xml, { xmlMode: true, withStartIndices: true, withEndIndices: true }).children,
  )) {
    const macro = node.attribs["ac:name"];
    if (!Object.hasOwn(wrappers, macro)) continue;
    for (const name of wrappers[macro])
      anchors.push({
        name,
        cross: false,
        macro,
        start: node.startIndex!,
        end: node.endIndex! + 1,
        id: node.attribs["ac:macro-id"],
        mode: name === "myauditform" ? "history" : "request",
      });
  }
  const parsed = parsePage({ id: page, version, xml, title: "", space: "" });
  for (const form of parsed.forms) {
    const { name: macro, start, end, id } = form.root;
    anchors.push({ name: form.name, cross: false, macro, start, end, id, mode: "definition" });
  }
  for (const { root, columns } of parsed.controls) {
    const { name: macro, start, end, id, target } = root;
    const mode = macro === "confiform-entry-register" ? "register" : macro === "confiform-table" ? "table" : "list";
    anchors.push({
      name: root.params.formName,
      cross: !!target,
      macro,
      start,
      end,
      id,
      mode,
      target,
      columns: columns.map((x) => x.fieldName).filter(Boolean),
    });
  }
  return anchors.sort((a, b) => a.start - b.start);
}
