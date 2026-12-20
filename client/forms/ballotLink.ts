import { protectedBallot } from "../../src/ballot/model";
import type { Questionnaire } from "../../src/forms/model";

export function ballotLink(q: Questionnaire) {
  if (!protectedBallot(q)) return;
  return q.id ? "/ballots?round=" + encodeURIComponent(q.id) : "/ballots";
}
