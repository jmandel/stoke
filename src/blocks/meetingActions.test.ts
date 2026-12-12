import { expect, test } from "bun:test";
import { actionItems, actionsOf, assignIds, actionExtension } from "./checklist";

test("attendance never assigns work; explicitly unassigned actions can mention someone", () => {
  const md = "## Attendance\n- [x] @alex\n### Guests\n- [ ] @bob\n\n## Actions\n- [ ] Unassigned: Talk to @bob by 2027-02-11\n- [ ] @alex Report back\n- [ ] Anonymous checkbox";
  const items = assignIds(actionItems(md, (x) => x), [], (x) => "i" + x.line);
  const stored = actionsOf({ extension: items.map(actionExtension) });
  expect(stored).toHaveLength(2);
  expect(stored[0].owner).toBeUndefined();
  expect(stored[0].due).toBe("2027-02-11");
  expect(stored[1].owner).toBe("alex");
});
