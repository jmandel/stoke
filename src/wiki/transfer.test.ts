import { expect, test } from "bun:test";
import { EXT } from "../model";
import { pageLinkExtension } from "../blocks/model";
import { archivedAs } from "./archive";
import { pageComposition, draftComposition } from "./model";
import { transferSummary } from "./transfer";

function page(id: string, title: string, markdown = "Text") {
  return pageComposition({ id, title, space: "old", sections: [{ markdown }] });
}
test("move review resolves within the branch and detects a different local target or ambiguity", () => {
  const root = page("root", "Minutes", "[[Agenda]] [[Existing]] [[Ambiguous]] [[Missing]]");
  root.extension = [
    ...(root.extension ?? []),
    pageLinkExtension(EXT.link, { type: "links to", text: "Existing", target: "Composition/old" }),
  ];
  const result = transferSummary(
    [root, page("agenda", "Agenda")],
    [
      { id: "unrelated", title: "Existing" },
      { id: "1", title: "Ambiguous" },
      { id: "2", title: "Ambiguous" },
    ],
  );
  expect(result.warnings).toEqual([
    "Minutes → Ambiguous · multiple local matches",
    "Minutes → Existing · different local target",
    "Minutes → Missing · no local match",
  ]);
});
test("move review counts hidden descendants separately and includes links in drafts", () => {
  const root = page("root", "Group");
  const draft = draftComposition(root, { title: "Draft", sections: [{ markdown: "[[Retired]]" }] });
  const result = transferSummary(
    [
      root,
      draft,
      archivedAs(page("child", "Retired"), "child"),
      { ...page("saved", "Skeleton"), status: "preliminary" },
    ],
    [],
  );
  expect(result).toEqual({
    pages: 3,
    archived: 1,
    drafts: 1,
    preliminary: 1,
    warnings: ["Draft (draft) → Retired · no local match"],
  });
});
