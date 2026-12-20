import { applyCalculated, instancePrefix, questions, sameAnswer, type FillState, type Questionnaire } from "../../src/forms/model";
import { ExprError, itemExpression, type LaunchContext } from "../../src/forms/sdc";

// Descendants are indexed by their parent's position in the answer array.
export function withoutOccurrence<T>(entries: Record<string, T>, key: string, index: number) {
  const result: Record<string, T> = {};
  for (const [path, value] of Object.entries(entries)) {
    const match = path.startsWith(key + "#") && /^(\d+)\//.exec(path.slice(key.length + 1));
    if (!match || +match[1] < index) result[path] = value;
    else if (+match[1] > index) {
      const prefix = instancePrefix(key, +match[1]);
      result[instancePrefix(key, +match[1] - 1) + path.slice(prefix.length)] = value;
    }
  }
  return result;
}

export function removeAnswer(state: FillState, key: string, index: number): FillState {
  const answers = withoutOccurrence(state.answers, key, index);
  answers[key] = answers[key].filter((_, i) => i !== index);
  return { answers, groups: withoutOccurrence(state.groups, key, index) };
}

// Move descendants from the pre-calculation state. Calculated children may
// already have been evaluated against the wrong occurrence, so evaluate again.
export function reconcileCalculated(q: Questionnaire, before: FillState, context: LaunchContext, next = applyCalculated(q, before, context)) {
  const parents = new Set(questions(q).filter(({ item }) =>
    item.repeats && item.item?.length && itemExpression(item, "calculatedExpression")
  ).map(({ item }) => item.linkId));
  if (!parents.size) return next;
  for (let pass = 0; pass <= parents.size; pass++) {
    const moves = new Map<string, Map<number, number>>();
    for (const key of Object.keys(before.answers)) {
      if (!parents.has(key.slice(key.lastIndexOf("/") + 1))) continue;
      const old = before.answers[key], current = next.answers[key] ?? [];
      if (JSON.stringify(old) === JSON.stringify(current)) continue;
      const indices = new Map<number, number>();
      current.forEach((answer, index) => {
        const prior = old.findIndex((a, i) => !indices.has(i) && sameAnswer(a, answer));
        if (prior >= 0) indices.set(prior, index);
      });
      moves.set(key, indices);
    }
    if (!moves.size) return next;
    // Only move the outermost changed parent on each path this pass.
    function remap<T>(entries: Record<string, T>, calculated: Record<string, T>) {
      const result: Record<string, T> = {};
      for (const path of new Set([...Object.keys(entries), ...Object.keys(calculated)])) {
        let target: string | undefined = path;
        let source = calculated;
        for (const match of path.matchAll(/#(\d+)\//g)) {
          const key = path.slice(0, match.index);
          const indices = moves.get(key);
          if (!indices) continue;
          source = entries;
          const index = indices.get(+match[1]);
          target = index === undefined ? undefined : instancePrefix(key, index) + path.slice(match.index + match[0].length - 1);
          break;
        }
        if (target !== undefined && Object.hasOwn(source, path)) result[target] = source[path];
      }
      return result;
    }
    before = {
      answers: remap(before.answers, next.answers),
      groups: remap(before.groups, next.groups),
    };
    next = applyCalculated(q, before, context);
  }
  throw new ExprError("Calculated repeating answers did not converge", "");
}

export function tryCalculation(previous: FillState, calculate: () => FillState) {
  try {
    const next = calculate();
    if (next.calculationError) return { state: previous, calculationError: next.calculationError.message };
    return { state: next, calculationError: "" };
  } catch (error) {
    if (!(error instanceof ExprError)) throw error;
    return { state: previous, calculationError: error.message };
  }
}
