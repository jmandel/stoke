import { protectedBallot } from "../ballot/model";
import { formRoleOf } from "../connectathon/questionnaires";
import { attendanceCanonical } from "../wiki/attendance-fhir";
import { schedulePrefix } from "../wiki/quarters";
import { isArchivedForm } from "./archive";
import { canonicalOf, EXT_FORM, ownerOf, type Questionnaire } from "./model";

// Only ordinary forms are eligible for page submissions. A ballot,
// attendance roll, issue operation or registration has its own launch context.
export function isPageQuestionnaire(
  q: Questionnaire,
): q is Questionnaire & { id: string; url: string; version: string } {
  return q.status === "active" && isPageDocumentTemplate(q);
}

// Retiring a template stops new records. Existing documents keep their pinned questions.
export function isPageDocumentTemplate(
  q: Questionnaire,
): q is Questionnaire & { id: string; url: string; version: string } {
  return (
    q.resourceType === "Questionnaire" &&
    (q.status === "active" || q.status === "retired") &&
    !!q.id &&
    !!q.url &&
    !!q.version &&
    /^[a-zA-Z0-9.-]{1,64}$/.test(q.id) &&
    q.id !== "." &&
    q.id !== ".." &&
    /^[a-z][a-z\d+.-]*:[^\s,|\\$]+$/i.test(q.url) &&
    !/[\s,|\\$]/.test(q.version) &&
    !!ownerOf(q) &&
    !isArchivedForm(q) &&
    !protectedBallot(q) &&
    !formRoleOf(q) &&
    !q.id.startsWith("wgm-") &&
    !q.url.startsWith(schedulePrefix) &&
    q.id !== "stoke-attendance-v1" &&
    q.url !== attendanceCanonical.split("|")[0] &&
    !q.extension?.some((e) => e.url === EXT_FORM.workflow || e.url === EXT_FORM.createsIssue)
  );
}
