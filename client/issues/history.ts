import { isDeletion, participantSystem } from "../../src/provenance";
import { readFieldChange } from "../../src/workflow/source-field";
import { readSourceMove, type SourceMove } from "../../src/workflow/source-move";
import { readBallotLink } from "../../src/workflow/ballot-links";
import { EXT, stateName, type Tracker } from "../../src/model";
import { authorOf, type QuestionnaireResponse } from "../../src/forms/model";

// Bulk Jira replay has one Task version for many transition records. The
// response, not the Task version, identifies an individual historical action.
export function issueHistory(target: string, changes: any[], forms: QuestionnaireResponse[]) {
  const responses = new Map(forms.filter((r) => r.subject?.reference === target).map((r) => [r.id, r]));
  const edits = [];
  const deletions = [];
  const originals: SourceMove[] = [];
  const native = new Map<string, { label?: string; form?: QuestionnaireResponse; systemAgent?: string; recorded?: string }>();
  const imported = [],
    links = [];
  for (const form of responses.values()) {
    if (!form.id?.startsWith("jr-") || form.status !== "completed") continue;
    const record = form.extension?.find((e: any) => e.url === EXT.transitionRecord);
    const part = (name: string) => record?.extension?.find((e: any) => e.url === name)?.valueCode;
    if (!part("code") || !part("to")) continue;
    const note = form.item?.find((i) => i.linkId === "note")?.answer?.[0]?.valueString || "";
    const inferred = /^(Synthesised from the HL7 Jira snapshot|Bridging Jira's move|Jira created this issue in )/.test(
      note,
    );
    imported.push({ form, author: authorOf(form), code: part("code"), from: part("from"), to: part("to"), inferred });
  }
  for (const r of changes) {
    const edit = readFieldChange(r);
    if (edit) {
      if (edit.target === target) edits.push(edit);
      continue;
    }
    const original = readSourceMove(r);
    if (original) {
      if (original.target === target) originals.push(original);
      continue;
    }
    const link = readBallotLink(r);
    if (link) {
      if ("Task/jira-" + link.issue.toLowerCase() === target) links.push(link);
      continue;
    }
    const version = r.target
      ?.find((x: any) => x.reference?.startsWith(target + "/_history/"))
      ?.reference.split("/")
      .at(-1);
    if (!version) continue;
    if (isDeletion(r)) {
      const who = r.agent?.find((a: any) => a.type?.coding?.some((c: any) =>
        c.system === participantSystem && c.code === "author"
      ))?.who;
      const author = /^Practitioner\/([A-Za-z0-9.-]+)(?:\/_history\/[^/]+)?$/.exec(who?.reference)?.[1];
      deletions.push({ at: String(r.recorded), deletion: {
        id: String(r.id), version: String(version), author, display: String(who?.display || "Unknown actor"),
      } });
      continue;
    }
    const ref = [...(r.entity || []).map((e: any) => e.what), ...(r.target || [])]
      .find((x) => x?.reference?.startsWith("QuestionnaireResponse/"))
      ?.reference.split("/")[1];
    if (ref?.startsWith("jr-")) continue;
    const form = ref && responses.get(ref);
    if (!native.has(version) || form) {
      // A batch import can add fields without changing the Task's previous
      // human author or the date when Jira last modified it.
      const who = r.agent?.length === 1 && r.agent[0].who;
      native.set(version, {
        label: r.reason?.[0]?.text || r.activity?.text || r.activity?.coding?.[0]?.display,
        form,
        ...(who?.display && !who.reference && !who.identifier ? { systemAgent: who.display, recorded: r.recorded } : {}),
      });
    }
  }
  imported.sort((a, b) => Date.parse(b.form.authored!) - Date.parse(a.form.authored!));
  links.sort((a, b) => b.at.localeCompare(a.at) || Number(b.history) - Number(a.history));
  const timeline = [
    ...deletions,
    ...imported.map((step) => ({ at: step.form.authored!, step })),
    ...edits.map((edit) => ({ at: edit.at, edit })),
    ...originals.map((original) => ({ at: original.at, original })),
  ].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  return { native, imported, links, timeline };
}
export function describeStep(step: ReturnType<typeof issueHistory>["imported"][number], tracker?: Tracker) {
  const action = tracker?.transitions.find((t) => t.code === step.code)?.name || step.code;
  const state = stateName(tracker, step.to);
  return { action, path: step.from && step.from !== step.to ? stateName(tracker, step.from) + " → " + state : state };
}
