import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
export type Split = "development" | "validation";
function verified(name: string) {
  const bytes = readFileSync(import.meta.dir + "/" + name);
  const digest = createHash("sha256").update(bytes).digest("hex");
  assert(
    readFileSync(import.meta.dir + "/SHA256SUMS", "utf8")
      .split("\n")
      .includes(digest + "  " + name)
  );
  return { digest, data: JSON.parse(bytes.toString()) };
}
export const people = verified("people.json").data as {
  id: string;
  role: string;
  situation: string;
  action: string;
  risk: string;
}[];
export function load(split: Split) {
  const { digest, data } = verified(split + ".json");
  const rows = data as string[][];
  const tasks = rows.map(
    (
      [
        persona,
        family,
        intent,
        group,
        situation,
        evidence,
        a,
        b,
        surface = "masthead",
      ],
      index
    ) => ({
      id:
        (split === "development" ? "D" : "V") +
        String(index + 1).padStart(2, "0"),
      persona,
      family,
      intent,
      group,
      situation,
      evidence,
      surface,
      attempts: [a, b],
    })
  );
  // Never pass the rubric, task family or the other query to a retrieval arm.
  const inputs = tasks.flatMap((t) =>
    t.attempts.map((query, i) => ({
      id: t.id + (i ? "b" : "a"),
      surface: t.surface,
      query,
    }))
  );
  return { digest, tasks, inputs };
}
