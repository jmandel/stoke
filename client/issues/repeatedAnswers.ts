import { instancePrefix, type FillState } from "../../src/forms/model";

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
