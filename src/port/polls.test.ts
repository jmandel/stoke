import { test, expect } from "bun:test";
import { archivedPoll } from "./polls";
const vote = (id: string, opts: string, comments: boolean) => `<ac:structured-macro ac:name="vote" ac:macro-id="${id}">
<ac:parameter ac:name="title">Approval</ac:parameter>
<ac:parameter ac:name="showComments">${comments}</ac:parameter>
<ac:parameter ac:name="changeableVotes">false</ac:parameter>
<ac:plain-text-body><![CDATA[${opts}]]></ac:plain-text-body></ac:structured-macro>`;
const convert = (value: string) =>
  archivedPoll({ id: "123", title: "Agenda", version: { number: 2 }, body: { storage: { value } } });
test("one archived questionnaire per sheet, unique groups despite duplicate titles and individual settings", () => {
  const sheet = convert(vote("a", "Yes\nNo", true) + vote("b", "A\nB\nC", false))!;
  expect(sheet.status).toBe("retired");
  expect(sheet.item.map((g) => g.linkId)).toEqual(["a", "b"]);
  expect(sheet.item[0].item.map((i) => i.type)).toEqual(["choice", "text"]);
  expect(sheet.item[1].item.map((i) => i.type)).toEqual(["choice"]);
  expect(sheet.item[1].item[0]).toMatchObject({
    answerOption: [
      { valueCoding: { display: "A" } },
      { valueCoding: { display: "B" } },
      { valueCoding: { display: "C" } },
    ],
  });
  expect(sheet.item[1].extension?.every((e) => e.valueBoolean === false)).toBe(true);
  expect(convert(vote("b", "A\nB\nC", false))?.item[0]).toEqual(sheet.item[1]);
});
test("missing options stay unknown and ordinary pages have no poll", () => {
  expect(convert("<p>vote</p>")).toBeUndefined();
  expect(convert(vote("a", "", false))?.item[0].item[0].type).toBe("display");
});
