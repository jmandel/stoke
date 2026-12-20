import { accepting } from "../../src/ballot/cycles";
import type { Definition } from "../../src/ballot/model";

// Pending votes span cycles. Signup and history follow the cycle picker.
export function groupBallots<T extends Definition>(matches: T[], cycle: string, now: number, needsVote: (round: T) => boolean) {
  const toVote: T[] = [], available: T[] = [], other: T[] = [];
  for (const round of matches) {
    if (needsVote(round)) toVote.push(round);
    else if ((round.schedule?.cycle || "") === cycle) {
      if (accepting(round, now)) available.push(round);
      else other.push(round);
    }
  }
  return { toVote, available, other };
}
