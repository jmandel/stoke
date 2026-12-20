import { answerMoves, applyCalculated, calculatedParents, instancePrefix, type Answer, type FillState, type Questionnaire } from "../../src/forms/model";
import { ExprError, type LaunchContext } from "../../src/forms/sdc";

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
  const parents = calculatedParents(q);
  if (!parents.size) return next;
  for (let pass = 0; pass <= parents.size; pass++) {
    const moves = new Map<string, Map<number, number>>();
    for (const key of Object.keys(before.answers)) {
      if (!parents.has(key.slice(key.lastIndexOf("/") + 1))) continue;
      const old = before.answers[key], current = next.answers[key] ?? [];
      if (JSON.stringify(old) === JSON.stringify(current)) continue;
      moves.set(key, answerMoves(old, current));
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

const linkIdOf = (key: string) => key.slice(key.lastIndexOf("/") + 1);

/**
 * Paths of entries under calculated parents, as the parents' answers stand in `now` instead of `was`.
 * Undefined if the answer an entry belongs to is gone. `depth` is how many such parents a path has.
 */
export function followParents(parents: Set<string>, was: Record<string, Answer[]>, now: Record<string, Answer[]>) {
  const moves = new Map<string, Map<number, number>>();
  const depth = (path: string) => [...path.matchAll(/#\d+\//g)].filter((m) => parents.has(linkIdOf(path.slice(0, m.index)))).length;
  const locate = (path: string): string | undefined => {
    let to = "", end = 0;
    for (const match of path.matchAll(/#(\d+)(?=\/)/g)) {
      const key = path.slice(0, match.index);
      to += path.slice(end, match.index);
      let index: number | undefined = +match[1];
      if (parents.has(linkIdOf(key))) {
        if (!moves.has(key)) moves.set(key, answerMoves(was[key] ?? [], now[to] ?? []));
        index = moves.get(key)!.get(index);
        if (index === undefined) return undefined;
      }
      to = instancePrefix(to, index);
      end = match.index + match[0].length;
    }
    return to + path.slice(end);
  };
  return { depth, locate };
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
