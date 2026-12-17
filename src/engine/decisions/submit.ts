// Submit the three-entry decision fixture through the real transaction path.
// Production transitions validate the workflow in ../transition.ts.
import type { SQL } from "bun";
import { transaction } from "../commit";
import { SearchError } from "../query";
import { parseResource, serializeResource } from "../wire";

type Decision = { actor: string; device?: string; key: string; bundle: any };
export async function commitDecision(db: SQL, scope: string, input: Decision) {
  const { actor, device, key } = input;

  const raw = serializeResource(input.bundle);

  const bundle = parseResource(raw);
  const [update, answer, proof] = bundle.entry ?? [];
  if (
    bundle.type !== "transaction" ||
    bundle.resourceType !== "Bundle" ||
    bundle.entry?.length !== 3 ||
    update?.request?.method !== "PUT" ||
    update.resource?.resourceType !== "Task" ||
    !/^Task\/[A-Za-z0-9.-]{1,64}$/.test(update.request.url) ||
    update.request.url !== "Task/" + update.resource.id ||
    ![answer, proof].every(
      (e, i) =>
        e?.request?.method === "POST" &&
        e.request.url === ["QuestionnaireResponse", "Provenance"][i] &&
        e.resource?.resourceType === e.request.url &&
        /^urn:uuid:[\da-f-]+$/i.test(e.fullUrl)
    ) ||
    answer.fullUrl === proof.fullUrl
  )
    throw new SearchError("Expected one versioned decision");
  if (
    answer.resource.subject?.reference !== update.request.url ||
    ![update.request.url, answer.fullUrl].every((k) =>
      proof.resource.target?.some((ref: any) => ref.reference === k)
    )
  )
    throw new SearchError("Inconsistent decision graph");
  return transaction(db, { actor, device, key, scope }, bundle);
}
