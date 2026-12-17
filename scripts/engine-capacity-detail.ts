// Replay the read dependencies of /browse/FHIR-… on an already booted
// workspace. Each panel starts only after the identifier search resolves.
// Keep analytics and live notifications out of this HTTP measurement.
import assert from "node:assert/strict";
import { collectPages } from "../client/api";
import { compile, requestPath, type Directory } from "../client/issues/query";
import { listingPath } from "../client/issues/listing";
import { issueBallots } from "../client/process/issueBallots";
import { evidence } from "../client/process/ballotEvidence";
import { taskToIssue } from "../src/model";
import { mentionSearch } from "../src/wiki/issueMentions";

export async function issueDetail(
  task: string, directory: Directory, origin: string, get: (path: string) => Promise<any>,
) {
  assert(/^Task\/jira-fhir-\d+$/.test(task));
  const key = task.slice("Task/jira-".length).toUpperCase();
  const start = performance.now();
  const bundle = await get("Task?identifier=" + encodeURIComponent(key) + "&_count=2");
  const record = bundle.entry?.find((e: any) =>
    e.resource.identifier?.some((id: any) => id.value === key))?.resource;
  assert(record && "Task/" + record.id === task, "Issue lookup did not return the expected record");
  const issue = taskToIssue(record);
  const main = performance.now() - start;
  const all = (path: string) => collectPages(path, get, origin);
  const subtasks = { ...compile("parent = " + key, directory), accurate: false };
  const panels: Record<string, number> = {};
  const measure = async (name: string, load: Promise<unknown>) => {
    await load;
    panels[name] = Math.round(performance.now() - start - main);
  };
  const links = issue.links.map(l => l.target.includes("/") ? l.target : "Task/" + l.target);
  assert(links.every(ref => /^[A-Z][a-zA-Z]+\/[a-zA-Z0-9.-]{1,64}$/.test(ref)), "Invalid link");
  await Promise.all([
    measure("comments", all("Communication?part-of=" + task + "&_sort=-sent&_count=100")),
    measure("files", all("DocumentReference?related=" + encodeURIComponent(task) + "&status=current&_count=100")),
    measure("mentions", get(mentionSearch(key))),
    measure("subtasks", get(listingPath(requestPath(subtasks, 0, 6, true, true), true))),
    measure("references", Promise.all(links.map(get))),
    measure("evidence", evidence(issue, all)),
    measure("ballots", issueBallots(null, get, all)),
  ]);
  return {main, panels, links: links.length};
}
