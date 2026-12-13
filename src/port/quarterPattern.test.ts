import { expect, test } from "bun:test";
import { archivedQuarters } from "./quarterPattern";
import { choicesFrom, unselectedFields } from "../wiki/quarterPattern";
const form = (...labels: string[]) =>
  '<ac:structured-macro ac:name="confiform">' +
  labels
    .map(
      (label) =>
        '<ac:structured-macro ac:name="confiform-field-definition"><ac:parameter ac:name="type">checkbox_group</ac:parameter><ac:parameter ac:name="fieldLabel">' +
        label +
        "</ac:parameter></ac:structured-macro>",
    )
    .join("") +
  "</ac:structured-macro>";
const page = (value: string, id = "123", space = "BRR") => ({
  id,
  space: { key: space },
  body: { storage: { value } },
});
test("archived weekday checkboxes carry no meeting dates, people or marks", () => {
  const q = archivedQuarters(page(form("Tues Q1", "Tues Q2", "Wed Q2", "Thurs Q1", "Other")))!;
  expect(q.status).toBe("retired");
  expect(q.item?.map((i) => i.linkId)).toEqual(["tue-q1", "tue-q2", "wed-q2", "thu-q1"]);
  expect(q.item?.every((i) => i.type === "boolean" && i.initial == null)).toBe(true);
  const [pattern] = choicesFrom([q], "cf-brr");
  expect(pattern.days).toBe(3);
  expect([...unselectedFields(pattern)]).toEqual(["1-q1", "2-q2"]);
});
test("only distinct patterns in the current space are offered and Saturday precedes Sunday for weekend meetings", () => {
  const input = form("Sat Q1", "Sun Q1");
  const get = (id: string, s: string) => archivedQuarters(page(input, id, s))!;
  const choices = choicesFrom([get("2", "FHIR"), get("1", "FHIR"), get("3", "CDS")], "cf-fhir");
  expect(choices).toHaveLength(1);
  expect(choices[0]).toMatchObject({ page: "2", days: 2, first: 6, sources: 2 });
});
test("never merge two forms or guess the intended schedule", () => {
  for (const source of [
    form("Mon Q1", "Mon Q1"),
    form("Mon Q1") + form("Wed Q2"),
    form("Mon Q1", "Tue Q6"),
    form("Mon Q1", "Other Q2"),
    form("Other"),
  ])
    expect(archivedQuarters(page(source))).toBeUndefined();
  expect(archivedQuarters(page(form("Mon Q1"), "1", "HL7BM"))).toBeUndefined();
});
import { parseQuarterBlock, quarterBlock, schedule, sessionsOf } from "../wiki/quarters";
test("Q0 from an imported form is available both in a dated meeting and a session page", () => {
  const q = archivedQuarters(page(form("Sun Q0", "Sun Q1", "Mon Q1")))!;
  const [pattern] = choicesFrom([q], "cf-brr");
  expect(pattern.zero).toBe(true);
  expect([...unselectedFields(pattern)]).toEqual(["1-q0"]);
  const id = "2028-01-09-q0";
  const dated = schedule("wgm-example", "cf-brr", "Test", [{ id, title: "Sunday Q0" }]);
  expect(sessionsOf(dated)[0].id).toBe(id);
  expect(parseQuarterBlock(quarterBlock(dated.id!, id))?.session).toBe(id);
});
