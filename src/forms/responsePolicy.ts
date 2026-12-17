import { protectedBallot } from "../ballot/model";
import { formRoleOf } from "../connectathon/questionnaires";
import { EXT } from "../model";
import { isArchivedForm } from "./archive";
import { EXT_FORM, canonicalOf, isPageSubmission, type Questionnaire, type QuestionnaireResponse } from "./model";
import { isSharedDocument, responseCollection, type Collection } from "./collection";
import { isPageDocumentTemplate, isPageQuestionnaire } from "./pageEligibility";

// The same decision drives links and direct editor URLs. The server checks the
// stored author, page grants and current form version again on each amendment.
export function canEditResponse(
  q: Questionnaire | undefined,
  qr: QuestionnaireResponse,
  me?: string,
  collection?: Collection,
) {
  if (
    !q ||
    !me ||
    !qr.questionnaire ||
    qr.questionnaire !== canonicalOf(q) ||
    isArchivedForm(qr) ||
    isArchivedForm(q) ||
    protectedBallot(q) ||
    qr.extension?.some((e: any) => e.url === EXT.transitionRecord) ||
    q.extension?.some((e) => e.url === EXT_FORM.workflow) ||
    formRoleOf(q)
  )
    return false;

  if (collection && isSharedDocument(collection)) {
    return (
      isPageSubmission(qr) &&
      responseCollection(qr) === collection.id &&
      collection.visibility === "readers" &&
      isPageDocumentTemplate(q) &&
      qr.status === "in-progress"
    );
  }
  if (qr.author?.reference !== "Practitioner/" + me) return false;
  if (isPageSubmission(qr)) return isPageQuestionnaire(q) && (qr.status === "completed" || qr.status === "amended");
  return qr.status === "in-progress" ? q.status === "active" : qr.status === "completed" || qr.status === "amended";
}
