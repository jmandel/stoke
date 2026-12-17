import { type Questionnaire, type QuestionnaireResponse, type QRItem } from "../../src/forms/model";
import { deepEqual } from "../../src/patch";

// Compare whole top-level items. A repeated group has no stable per-instance
// identity, so always review a collision as one block rather than guessing.
export function reviewDocument(
  q: Questionnaire,
  base: QuestionnaireResponse,
  local: QuestionnaireResponse,
  latest: QuestionnaireResponse,
) {
  const blocks = (r: QuestionnaireResponse, id: string) => r.item?.filter((i) => i.linkId === id) ?? [];
  const changes = (q.item ?? []).map((question) => {
    const id = question.linkId,
      original = blocks(base, id),
      mine = blocks(local, id),
      theirs = blocks(latest, id);
    return {
      id,
      title: question.text || id,
      mine,
      theirs,
      changed: !deepEqual(original, mine),
      remote: !deepEqual(original, theirs),
      same: deepEqual(mine, theirs),
    };
  });
  const conflicts = changes.filter((c) => c.changed && c.remote && !c.same);
  return {
    latest,
    conflicts,
    merged(choices: Map<string, "mine" | "theirs">): QuestionnaireResponse {
      if (conflicts.some((c) => !choices.has(c.id))) throw Error("Review each changed answer.");
      const item: QRItem[] = changes.flatMap((c) =>
        c.changed && choices.get(c.id) !== "theirs" ? c.mine : c.theirs,
      );
      return { ...latest, item: item.length ? item : undefined };
    },
  };
}
