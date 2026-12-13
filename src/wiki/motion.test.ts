import { expect, test } from "bun:test";
import { motionText, motions, parseMotion, type Motion } from "./motion";
const m: Motion = {
  id: "abc",
  outcome: "Carried",
  question: "Approve\n\nwith changes",
  moved: "",
  seconded: "",
  issues: ["FHIR-1"],
  withdrawn: ["FHIR-2"],
};
test("preserve multiline motion, distinguish missing tally from zero and skip fenced examples", () => {
  const raw = motionText(m);
  expect(parseMotion(raw)).toEqual(m);
  expect(parseMotion(motionText({ ...m, tally: [0, 0, 0] }))?.tally).toEqual([0, 0, 0]);
  expect(motions("````md\n" + raw + "\n````\n" + raw)).toHaveLength(1);
});
test("reject overlapping lists, duplicate questions, partial or negative tally", () => {
  const raw = motionText(m);
  expect(() => motionText({ ...m, issues: m.withdrawn })).toThrow();
  for (const row of ["id other", "tally 0 0", "tally -1 3 2", "extra value"])
    expect(parseMotion(raw.replace("id abc", "id abc\n" + row))).toBeUndefined();
});
