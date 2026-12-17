import { taskToIssue, type Issue } from "../../src/model";

export const definition = (v: Issue) => v.links.find((l) => l.type === "ballot definition")?.target;
export const feedback = (v: Issue) => v.links.filter((l) => l.type === "votes on").map((l) => l.target);
export const keyFor = (id: string) => (/^jira-[a-z]+-\d+$/.test(id) ? id.slice(5).toUpperCase() : "");
const columns =
  "&_count=100&_elements=id,identifier,code,extension,partOf,businessStatus,statusReason,requester,description";

export async function evidence(issue: Issue, all: (path: string) => Promise<any[]>) {
  const submission = issue.type === "ballot-submission";
  const vote = issue.type === "ballot-vote";
  const records = new Map<string, Issue>([[issue.id, issue]]);
  async function collect(ids: (string | undefined)[]) {
    const pending = [...new Set(ids.filter((id): id is string => !!id && !!keyFor(id) && !records.has(id)))];
    for (let n = 0; n < pending.length; n += 60) {
      const tasks = await all("Task?_id=" + pending.slice(n, n + 60).join(",") + columns);
      for (const t of tasks) records.set(t.id, taskToIssue(t));
    }
  }
  const votes = vote
    ? [issue]
    : (await all("Task?" + (submission ? "part-of" : "link-target") + "=Task/" + issue.id + columns))
        .map(taskToIssue)
        .filter(
          (v) => v.type === "ballot-vote" && (submission ? v.parent === issue.id : feedback(v).includes(issue.id))
        );
  const selected = [
    ...new Set(
      (issue.fields.selectedballot ?? [])
        .filter((k) => /^BALLOT-\d+$/.test(k))
        .map((k) => "jira-" + k.toLowerCase())
    ),
  ];
  await collect(selected);
  for (const id of selected) {
    const v = records.get(id);
    if (v?.type === "ballot-vote" && !votes.some((row) => row.id === id)) votes.push(v);
  }
  await collect(votes.flatMap((v) => [v.parent, ...(submission || vote ? feedback(v) : [])]));
  const groups = new Map<string, { vote?: Issue; parent?: Issue; id?: string }[]>();
  function add(v?: Issue, id?: string) {
    const parent = id ? records.get(id) : undefined;
    const def = (v && definition(v)) || (parent && definition(parent)) || "";
    const rows = groups.get(def) ?? [];
    rows.push({ vote: v, parent, id });
    groups.set(def, rows);
  }
  for (const v of votes) add(v, v.parent);
  for (const id of selected) if (!votes.some((v) => v.parent === id || v.id === id)) add(undefined, id);
  if (submission && !votes.length) add(undefined, issue.id);
  await collect([...groups.keys()]);
  return { records, groups, votes, selected };
}
