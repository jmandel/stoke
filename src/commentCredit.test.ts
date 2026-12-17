import { expect, test } from "bun:test";
import { CREDITED_AUTHOR, commentPeople, commToComment, preserveCommentCredit } from "./model";

const credit = { url: CREDITED_AUTHOR, valueReference: { reference: "Practitioner/writer" } };
const other = { url: "https://example.org/quote", valueString: "line one" };
const sender = { reference: "Practitioner/legacy" };

test("reviewed comments credit the writer without changing who sent them", () => {
  for (const reference of ["Task/issue", "Composition/page"]) {
    const r = { partOf: [{ reference }], sender, extension: [credit] };
    expect(commToComment(r)).toMatchObject({ author: "writer", sender: "legacy" });
    expect(commentPeople(r)).toEqual(["legacy"]);
    for (const extension of [[], [credit, credit], [{ ...credit, valueReference: { reference: "Group/other" } }]]) {
      expect(commToComment({ ...r, extension }).author).toBe("legacy");
    }
  }
});

test("ordinary writes preserve stored credit and cannot set or remove it", () => {
  const proposal = { sender, extension: [other, credit] };
  preserveCommentCredit(proposal);
  expect(proposal.extension).toEqual([other]);
  preserveCommentCredit(proposal, { extension: [credit] });
  expect(proposal.extension).toEqual([other, credit]);
  const next = { sender, extension: [{ ...credit, valueReference: { reference: "Practitioner/other" } }] };
  preserveCommentCredit(next, proposal);
  expect(next.extension).toEqual([credit]);
  preserveCommentCredit(next);
  expect(next).not.toHaveProperty("extension");
});
