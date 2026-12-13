import { fencedBlocks } from "./fences";
import { issueKey } from "../port/links";

export const outcomes = ["Proposed", "Carried", "Failed", "Deferred", "Withdrawn"] as const;
export type Motion = {
  id: string;
  question: string;
  moved: string;
  seconded: string;
  outcome: (typeof outcomes)[number];
  tally?: [number, number, number];
  issues: string[];
  withdrawn: string[];
};
export function issueList(text: string) {
  const keys = new Set<string>();
  for (const token of text.split(/[\s,;]+/).filter(Boolean)) {
    const key = issueKey(token) || token.toUpperCase();
    if (!/^[A-Z][A-Z0-9_]+-\d+$/.test(key)) throw Error("Use issue keys or browse links. Check " + token);
    keys.add(key);
  }
  return [...keys];
}
export function motionText(m: Motion) {
  if (!m.question.trim()) throw Error("Enter the motion.");
  if (!outcomes.includes(m.outcome) || !/^[a-zA-Z0-9.-]{1,64}$/.test(m.id))
    throw Error("Invalid motion identifier or outcome.");
  if (m.tally && (m.tally.length !== 3 || m.tally.some((n) => !Number.isSafeInteger(n) || n < 0)))
    throw Error("Enter a whole number for all three counts or leave them all blank.");
  if (m.withdrawn.some((k) => m.issues.includes(k))) throw Error("Move withdrawn issues out of the included list.");
  return [
    "```motion",
    "id " + m.id,
    "outcome " + m.outcome,
    ...m.question
      .trim()
      .split(/\r?\n/)
      .map((x) => "text " + x),
    m.moved && "moved " + m.moved,
    m.seconded && "seconded " + m.seconded,
    m.tally && "tally " + m.tally.join(" "),
    m.issues.length ? "issues " + m.issues.join(" ") : "",
    m.withdrawn.length ? "withdrawn " + m.withdrawn.join(" ") : "",
    "```",
  ]
    .filter(Boolean)
    .join("\n");
}
export function parseMotion(raw: string): Motion | undefined {
  if (!raw.startsWith("```motion\n") || !raw.endsWith("\n```")) return;
  const data = new Map<string, string>();
  for (const line of raw.split("\n").slice(1, -1)) {
    const match = /^(id|outcome|text|moved|seconded|tally|issues|withdrawn) (.*)$/.exec(line);
    if (!match) return;
    const [, key, value] = match;
    if (data.has(key) && key !== "text") return;
    data.set(key, data.has(key) ? data.get(key) + "\n" + value : value);
  }
  const get = (key: string) => data.get(key) ?? "";
  try {
    if (data.has("tally") && !/^\d+ \d+ \d+$/.test(get("tally"))) return;
    const result: Motion = {
      id: get("id"),
      question: get("text"),
      moved: get("moved"),
      seconded: get("seconded"),
      outcome: get("outcome") as Motion["outcome"],
      ...(data.has("tally") && { tally: get("tally").split(" ").map(Number) as Motion["tally"] }),
      issues: issueList(get("issues")),
      withdrawn: issueList(get("withdrawn")),
    };
    motionText(result);
    return result;
  } catch {
    return;
  }
}
export const motions = (text: string) => fencedBlocks(text, "motion", parseMotion);
export const motionPath = (page: string, version: string, id: string) =>
  "/pages/" + page + "?version=" + version + "&motion=" + id;
