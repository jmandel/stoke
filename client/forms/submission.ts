import { pageSubmissionSystem, authorOf, requestOf, type QuestionnaireResponse } from "../../src/forms/model";
import { isSharedDocument, type Collection, collectionExtension, responseCollection } from "../../src/forms/collection";
import { NS } from "../../src/model";
import { deepEqual } from "../../src/patch";
import { read, write } from "../api";

// Keep the same identifier across retries, including when the response to
// the first POST was lost. Never substitute a different response for this one.
export async function submitResponse(
  body: QuestionnaireResponse,
  me: string,
  nonce: string,
  recover: (earlier: QuestionnaireResponse) => void,
  page?: string,
  collection?: Pick<Collection, "id" | "versionId"> & Partial<Pick<Collection, "amend">>,
) {
  const headers: Record<string, string> = {};
  if (collection) {
    if (!collection.versionId) throw Error("Refresh the collection before submitting.");
    headers["X-Stoke-Collection-Version"] = collection.versionId;
  }
  if ((page && !collection) || isSharedDocument(collection)) body = { ...body, status: "in-progress" };
  if (collection) body = { ...body, extension: [...(body.extension ?? []), collectionExtension(collection.id)] };
  else if (page) body = { ...body, subject: { reference: "Composition/" + page } };
  const identifier = {
    system: page || collection ? pageSubmissionSystem : NS + "/identifier/form-submission",
    value: nonce,
  };
  const token = "identifier=" + encodeURIComponent(identifier.system + "|" + nonce);
  let out: QuestionnaireResponse;
  try {
    out = await write("POST", "QuestionnaireResponse", { ...body, identifier }, { ...headers, "If-None-Exist": token });
  } catch (e: any) {
    if (e.status !== 409) throw e;
    out = (await read("QuestionnaireResponse?" + token)).entry?.[0]?.resource;
    if (!out || out.identifier?.system !== identifier.system || out.identifier?.value !== nonce) throw e;
  }
  if (
    !out?.id ||
    (collection && (responseCollection(out) !== collection.id || out.identifier?.system !== pageSubmissionSystem)) ||
    (page && !collection && (!responseCollection(out) || out.identifier?.system !== pageSubmissionSystem)) ||
    out.questionnaire !== body.questionnaire ||
    (authorOf(out) || "") !== me ||
    requestOf(out) !== requestOf(body)
  ) {
    throw Error("Couldn’t confirm which response was saved. Keep this window open and retry.");
  }
  // An earlier conditional create may have succeeded with different answers.
  // Keep the user's latest edits intact so they can amend the saved version.
  if (out.status !== body.status || !deepEqual(out.item ?? [], body.item ?? [])) {
    recover(out);
    throw Error("Stoke saved an earlier version. The changes shown here haven’t been saved.");
  }
  return out;
}
