import { expect, test } from "bun:test";
import { voting } from "../../src/ballot/rules";
import type { Definition } from "../../src/ballot/model";
import { groupBallots } from "./groupBallots";

test("pending votes span cycles while signups and other rows stay in the selected cycle", () => {
  const date = (time: number) => new Date(time).toISOString();
  function ballot(cycle: string, opens: number, state = "scheduled") {
    return {
      phase: "open", opens: date(opens), ends: date(100),
      schedule: { cycle, state, signup: date(0), cutoff: date(opens) },
    } as Definition;
  }
  const signup = ballot("summer", 80);
  const local = ballot("summer", 20);
  const remote = ballot("spring", 10);
  const postponed = ballot("summer", 10, "postponed");
  const rows = [signup, local, remote, postponed, ballot("fall", 80)];
  expect(groupBallots(rows, "summer", 50, (r) => voting(r, 50))).toEqual({
    toVote: [local, remote], available: [signup], other: [postponed],
  });
});
