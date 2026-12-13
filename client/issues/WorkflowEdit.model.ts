import { EXT, basicToWorkflow, type Workflow, type Role } from "../../src/model";
import type { Impact } from "./WorkflowImpact.model";

export interface Edits {
  labels: Map<string, string>;
  roles: Map<string, Role>;
  moves: Map<string, string>;
}
export const blankEdits = (): Edits => ({ labels: new Map(), roles: new Map(), moves: new Map() });
export const roleNames: Record<Role, string> = { anyone: "Signed in", members: "Member or lead", leads: "Lead" };
export function permitted(role: Role, required: Role) {
  return role === "leads" || required === "anyone" || role === required;
}

// Change only parts we expose, preserving the source Basic and unrecognized extensions.
export function planWorkflow(impact: Impact, edits: Edits, previous?: Workflow) {
  const current = impact.workflow;
  if (!current.versionId || !current.raw) throw Error("Reload the current workflow before editing.");
  const source = previous ?? current;
  if (source.id !== current.id || source.key !== current.key || source.source !== current.source)
    throw Error("Choose a version of this workflow.");
  const resource = structuredClone(source.raw);
  resource.meta = { ...current.raw.meta, versionId: current.versionId };
  delete resource.meta.lastUpdated;
  const changes: string[] = [];
  const mappings: { from: string; to: string; expected: number }[] = [];
  let moves = 0;
  if (previous) {
    if (
      current.states.some(
        (s) =>
          !previous.states.some((p) => p.code === s.code && p.category === s.category && p.taskStatus === s.taskStatus),
      ) ||
      current.types.some((t) => !previous.types.some((p) => p.code === t.code)) ||
      current.resolutions.some(
        (t) => !previous.resolutions.some((p) => p.code === t.code && p.taskStatus === t.taskStatus),
      )
    )
      throw Error(
        "That version would remove or reclassify existing states, issue types or resolutions. Migrate affected issues first.",
      );
    changes.push(
      "Restore the workflow definition from version " + previous.versionId + ". Issues keep their current states.",
    );
    for (const s of previous.states) {
      const before = current.states.find((t) => t.code === s.code);
      if (!before) changes.push("Restore state " + s.name + ".");
      else if (before.name !== s.name) changes.push("Rename " + before.name + " to " + s.name + ".");
    }
    for (const t of previous.transitions) {
      const before = current.transitions.find((x) => x.code === t.code);
      if (!before) changes.push("Restore action " + t.name + ".");
      else if (before.who !== t.who) changes.push(t.name + " · " + roleNames[before.who] + " → " + roleNames[t.who]);
    }
    for (const t of current.transitions)
      if (!previous.transitions.some((x) => x.code === t.code)) changes.push("Remove action " + t.name + ".");
  }
  const retained = source.states.filter((s) => !edits.moves.has(s.code));
  if (!retained.length) throw Error("Keep at least one state.");
  for (const [from, to] of edits.moves) {
    const row = impact.rows.find((r) => r.code === from);
    const destination = retained.find((s) => s.code === to);
    if (!row || !destination) throw Error("Choose a remaining destination for each retired state.");
    moves += row.total;
    mappings.push({ from, to, expected: row.total });
    changes.push(
      "Retire " +
        row.name +
        " and move " +
        row.total.toLocaleString() +
        " issues to " +
        (edits.labels.get(to)?.trim() || destination.name) +
        ".",
    );
  }
  if (moves > 2000) throw Error("More than 2,000 issues would move. Move issues in smaller steps first.");
  resource.extension = resource.extension.filter((e: any) => {
    if (![EXT.workflowState, EXT.workflowTransition].includes(e.url)) return true;
    const part = (k: string) => e.extension.find((p: any) => p.url === k);
    const code = part("code").valueCode;
    if (e.url === EXT.workflowState) {
      if (edits.moves.has(code)) return false;
      const name = part("name"),
        label = edits.labels.get(code)?.trim() ?? name.valueString;
      if (!label) throw Error("Give every retained state a name.");
      if (label !== name.valueString) {
        changes.push("Rename " + name.valueString + " to " + label + ".");
        name.valueString = label;
      }
      return true;
    }
    const transition = source.transitions.find((t) => t.code === code)!;
    const { name, from, to, who } = transition;
    const removed = from.filter((k) => edits.moves.has(k));
    if (removed.length) {
      // An empty source list denotes a create action. Never turn a normal
      // transition into a create action by taking out its last source.
      if (removed.length === from.length) {
        changes.push("Remove " + name + " (" + code + ") because no starting states remain.");
        return false;
      }
      changes.push("Remove " + removed.join(", ") + " from the starting states for " + name + " (" + code + ").");
      e.extension = e.extension.filter((p: any) => p.url !== "from" || !edits.moves.has(p.valueCode));
    }
    if (edits.moves.has(to)) {
      part("to").valueCode = edits.moves.get(to);
      changes.push("Redirect " + name + " (" + code + ") to " + edits.moves.get(to) + ".");
    }
    const role = edits.roles.get(code);
    if (role && role !== who) {
      changes.push(name + " (" + code + ") · " + roleNames[who] + " → " + roleNames[role]);
      if (part("who")) part("who").valueCode = role;
      else e.extension.push({ url: "who", valueCode: role });
    }
    return true;
  });
  const workflow = basicToWorkflow(resource);
  const names = workflow.states.map((x) => x.name.trim().toLowerCase());
  if (new Set(names).size !== names.length) throw Error("State names must be distinct.");
  if (!workflow.transitions.some((t) => !t.from.length)) throw Error("The workflow needs a create action.");
  return {
    workflow,
    changes,
    moves,
    body: {
      resourceType: "Parameters",
      parameter: [
        { name: "workflow", resource },
        ...mappings.map((m) => ({
          name: "map",
          part: [
            { name: "from", valueCode: m.from },
            { name: "to", valueCode: m.to },
            { name: "expected", valueInteger: m.expected },
          ],
        })),
      ],
    },
  };
}
