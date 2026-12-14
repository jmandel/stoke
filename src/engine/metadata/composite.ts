import { EXT_ACTION } from "../../blocks/checklist";
import { searchParameter } from "../../conformance/search-params";

export const actionState = searchParameter({
  id: "composition-action-owner-state",
  base: "Composition",
  code: "action-owner-state",
  type: "composite",
  description: "An owner and completion flag on the same action item.",
  expression: `Composition.extension('${EXT_ACTION}')`,
  component: [
    { id: "composition-action-owner", expression: "extension('owner').value" },
    { id: "composition-action-done", expression: "extension('done').value" },
  ],
});
