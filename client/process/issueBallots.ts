import { ballotQuery } from "../../src/ballot/model";
import type { BallotRole } from "../../src/ballot/authority";
import type { Submission } from "../../src/ballot/rules";

type Access = {roles: BallotRole[]; eligible: string[]};
type ResponseRow = Submission & {version: string; authored: string};

export async function issueBallots(
  requested: string | null,
  get: (path: string) => Promise<any>,
  all: (path: string) => Promise<any[]>,
) {
  const { rows, ...access }: Access & {rows: ResponseRow[]} = await get("Basic/$ballot-roles?context=issue");
  const forms = rows.length || requested ? await all("Questionnaire?" + ballotQuery) : [];
  return {rows, access, forms};
}
