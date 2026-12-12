// The October 20 TSC poll (498542421) specified how to treat unexplained
// negatives. Keep both the submitted choice and this poll's counted choice.
import { EXT, type Issue } from "../model";
import type { QuestionnaireResponse } from "../forms/model";

export const choices = ["Affirmative", "Negative", "Abstain", "Refer to call"] as const;
export function pollBlock(issue: Issue, code: string, now: number) {
  if (code !== "tsc-vote" || issue.type !== "publication-request") return;
  if (!(now < Date.parse(issue.fields.pollend?.[0] ?? ""))) return "The e-vote has ended.";
}
export function publicationConstraint(issue: Issue, code: string, now: number) {
  const blocked = pollBlock(issue, code, now);
  if (blocked) return { status: 409, message: blocked };
  if (code === "tsc-open") {
    const end = issue.fields.pollend?.[0] ?? "";
    if (!/T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(end) || !(Date.parse(end) > now))
      return { status: 422, message: "Choose a future e-vote deadline with a time zone." };
  }
  if (code === "publish") {
    const url = issue.fields.publishedurl?.[0] ?? "";
    if (!/^https?:\/\//i.test(url) || !URL.canParse(url))
      return { status: 422, message: "Link the published release using its full URL." };
  }
}
export function countPoll(responses: QuestionnaireResponse[]) {
  const latest = new Map<string, { author: string; at: string; choice: string; counted: string; reason: string }>();
  for (const r of responses) {
    const step = r.extension?.find((e: any) => e.url === EXT.transitionRecord)?.extension;
    if (!step?.some((e: any) => e.url === "code" && e.valueCode === "tsc-vote")) continue;
    const answer = (key: string) => r.item?.find((i) => i.linkId === key)?.answer?.[0]?.valueString?.trim() || "";
    const choice = answer("position"),
      reason = answer("reason"),
      author = r.author?.reference?.split("/")[1];
    if (!author || !r.authored || !choices.some((c) => c === choice)) continue;
    const prior = latest.get(author);
    if (prior && Date.parse(prior.at) >= Date.parse(r.authored)) continue;
    latest.set(author, {
      author,
      at: r.authored,
      choice,
      reason,
      counted: choice === "Negative" && !reason ? "Abstain" : choice,
    });
  }
  const votes = [...latest.values()].sort((a, b) => a.author.localeCompare(b.author));
  return {
    votes,
    counts: choices.map((choice) => ({ choice, total: votes.filter((v) => v.counted === choice).length })),
  };
}
