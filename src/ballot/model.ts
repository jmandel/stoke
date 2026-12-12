// Small, explicitly local ballot class. The Task tree owns the state. Client and proxy
// share projection and eligibility rules, including the distinction between close and now.
import {
  type Issue, type Workflow, type FieldSet, type TrackerRecord, joinTracker, taskToIssue,
} from "../model";
import { item, transitionForm } from "../workflow/forms";

export const BALLOT = "tracker-ballot";
export const SPEC = "Home Monitoring IG (local exercise)";
export const FEEDBACK = ["ballot-feedback-1", "ballot-feedback-2"];
export const MEMBERS = [
  { id: "ballot-alex", name: "Alex Kim" },
  { id: "ballot-sam", name: "Sam Lee" },
  { id: "ballot-maya", name: "Maya Chen" },
];
export const CHAIR = "ballot-chair";
export const person = (id?: string) => id === CHAIR ? "Casey Morgan" : MEMBERS.find(m => m.id === id)?.name ?? "Guest";
export const actions = {
  start: "Begin registration", register: "Register", open: "Open voting", vote: "Record comment vote",
  position: "Set overall choice", close: "Close voting", withdraw: "Withdraw negative", finalize: "Lock round",
  next: "Prepare next round",
};
export type Action = keyof typeof actions;
export type Command = { action: Action; version: string; round: string; choice?: string; feedback?: string; feedbackVersion?: string; reason?: string };
export const stateNames: Record<string, string> = {
  dormant: "Between cycles", registration: "Registration", open: "Voting open", closed: "Reconciling", final: "Final",
  pending: "No vote yet", negative: "Negative", affirmative: "Affirmative", abstain: "Abstain",
  unvoted: "Vote removed", withdrawn: "Withdrawn", none: "Explicit no vote",
};
export const voteChoices = ["affirmative", "negative", "unvoted"];
export const baseChoices = ["affirmative", "abstain", "none"];
const fieldLabels = {
  round: "Round", atclose: "At close", explicit: "Personal choice", original: "Original feedback", atlock: "Final response",
  started: "Registration began", opened: "Voting opened", deadline: "Voting deadline", closed: "Voting closed",
  locked: "Round locked", reason: "Withdrawal reason", feedback: "Feedback key", total: "Record count", eventid: "Last action",
};
export const ballotFields: FieldSet = {
  id: "fields-ballot", key: "ballot", name: "Local ballot",
  fields: Object.entries(fieldLabels).map(([key, name]) => ({ key, name, multiple: false, type: ["original", "atlock", "reason"].includes(key) ? "markdown" : "text" })),
};
export const ballotWorkflow: Workflow = {
  id: "workflow-ballot", key: "ballot", name: "Organizational ballot exercise",
  description: "Task/$ballot validates the roster, feedback and period together. Standard issue transitions do not change a ballot.",
  states: Object.entries(stateNames).map(([code, name]) => ({
    code, name, category: code === "dormant" ? "new" : code === "final" || code === "withdrawn" ? "done" : "indeterminate",
    taskStatus: code === "dormant" ? "draft" : code === "final" || code === "withdrawn" ? "completed" : "in-progress",
  })),
  types: ["Definition", "Submission", "Vote"].map(name => ({ name, code: name.toLowerCase(), pickable: false })),
  resolutions: [], locked: Object.keys(fieldLabels), transitions: [],
};
export const ballotRecord: TrackerRecord = {
  id: BALLOT, key: "BALLOT", name: "BALLOT · Organizational ballots", counter: 1,
  workflow: ballotWorkflow.id, fieldSet: ballotFields.id,
  description: "Local practice only. Fictional membership, registration and feedback. No connection to Ballot Desktop.",
};
export const ballotTracker = joinTracker(ballotRecord, ballotWorkflow, ballotFields);
// SDC recalculates the acting member from the verified launch context, never from a name in the request.
export const ballotForm = transitionForm(ballotWorkflow, "action", "Local ballot action", [
  item("action", "Action", "choice", { required: true, options: Object.keys(actions) }),
  item("actor", "Acting account", "string", { calculated: "%user.id" }),
  item("choice", "Position", "choice", { options: [...new Set([...voteChoices, ...baseChoices])] }),
  item("feedback", "Feedback item", "string"),
  item("reason", "Reason", "text"),
]);

export function newRecord(id: string, type: string, summary: string, status: string, space: string, round: number, who: string, now: string): Issue {
  return { id, key: "", type, summary, description: ballotRecord.description!, status, priority: "urgent",
    done: false, tracker: BALLOT, reporter: who, assignee: who, space, fields: { round: [String(round)] },
    created: now, updated: now, labels: ["local-exercise"], links: [] };
}
export function makeDefinition(round: number, space: string, now: string) {
  const def = newRecord("ballot-round-"+round, "definition", SPEC+" · Round "+round, "dormant", space, round, CHAIR, now);
  def.fields.total = ["1"];
  def.raw = { input: [
    ...MEMBERS.map(m => ({ type: { text: "Eligible voter" }, valueReference: { reference: "Practitioner/"+m.id, display: m.name } })),
    ...FEEDBACK.map(id => ({ type: { text: "Feedback in scope" }, valueReference: { reference: "Task/"+id } })),
  ] };
  return def;
}
export function focusOf(v: Issue) { return v.raw?.focus?.reference?.replace(/^Task\//, "") as string | undefined; }
export const currentVote = (v: Issue) => v.status === "negative" || v.status === "affirmative";
export const resolved = (i: Issue) => ["resolved-change-required","resolved-no-change","applied","published"].includes(i.status);
export function overall(explicit: string | undefined, choices: string[]) {
  if (choices.includes("negative")) return "negative";
  if (choices.includes("affirmative")) return "affirmative";
  return explicit || "pending";
}
export function eligible(i: Issue) {
  return FEEDBACK.includes(i.id) && i.tracker === "tracker-fhir" && i.fields.specification?.includes(SPEC)
    && ["submitted","triaged","waiting-for-input"].includes(i.status) && i.type === "change-request";
}
export function inWindow(def: Issue, at: number) {
  return def.status === "open" && Date.parse(def.fields.opened?.[0]) <= at && at < Date.parse(def.fields.deadline?.[0]);
}
export function project(tasks: any[], feedback: Issue[], round?: string) {
  const records = tasks.map(taskToIssue).filter(i => i.tracker === BALLOT);
  const definitions = records.filter(i => i.type === "definition").sort((a,b) => Number(b.fields.round[0])-Number(a.fields.round[0]));
  const def = round ? definitions.find(x => x.id === round) : definitions[0];
  if (!def) throw new Error("Ballot definition not found. Check the local exercise seed.");
  const submissions = records.filter(i => i.type === "submission" && i.parent === def.id);
  const votes = records.filter(i => i.type === "vote" && submissions.some(s => s.id === i.parent));
  if (Number(def.fields.total?.[0]) !== submissions.length + votes.length + 1 || feedback.length !== FEEDBACK.length)
    throw new Error("The ballot record is incomplete. Refresh before continuing.");
  const submission = (id: string) => submissions.find(s => s.assignee === id);
  const positions = (id: string) => votes.filter(v => v.parent === submission(id)?.id);
  const vote = (id: string, target: string) => positions(id).find(v => focusOf(v) === target);
  return { def, definitions, submissions, votes, feedback, submission, positions, vote };
}
export type Round = ReturnType<typeof project>;
// A single small fixture. Refuse an incomplete search rather than show a partial tally.
export const ballotSearch = "Task?tracker=Basic/"+BALLOT+"&_count=200";
export async function loadBallot(read: (path: string)=>Promise<any>, round?: string): Promise<Round> {
  return (await loadRounds(read))(round);
}
export async function loadRounds(read: (path:string)=>Promise<any>) {
  const [bundle, ...tasks] = await Promise.all([read(ballotSearch), ...FEEDBACK.map(id => read("Task/"+id))]);
  if (!bundle || bundle.resourceType !== "Bundle" || bundle.link?.some((l: any) => l.relation === "next") || tasks.some(t => t?.resourceType !== "Task"))
    throw new Error("The local ballot could not be read in full.");
  const records=(bundle.entry || []).map((e:any)=>e.resource);
  const feedback = tasks.map(taskToIssue);
  return (round?:string) => project(records,feedback,round);
}
