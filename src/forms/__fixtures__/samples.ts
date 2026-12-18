// Three example forms for the forms and agent-prompt tests, in Connectathon 44 spaces.
import { NS } from "../../model";
import { mappingExtension } from "../extract";
import { EXT_FORM, computerName, withSpace, type AnswerOption, type QItem, type Questionnaire } from "../model";

let system = "";
const opts = (...xs: [string, string][]): AnswerOption[] => xs.map(([code, display]) => ({ valueCoding: { system, code, display } }));
const help = (linkId: string, text: string): QItem => ({ linkId: `${linkId}-help`, type: "display", text });

/** Option codes use the form's own system; set it before building the items. */
const begin = (id: string) => { system = `${NS}/Questionnaire/${id}/answers`; };
function form(id: string, title: string, space: string, description: string, item: QItem[], extra: Partial<Questionnaire> = {}): Questionnaire {
  return withSpace({
    resourceType: "Questionnaire", id, url: `${NS}/Questionnaire/${id}`, version: "1", name: computerName(title), title,
    status: "active", date: "2026-12-11T00:00:00Z", publisher: "jmandel-bot", description, item,
    extension: [{ url: EXT_FORM.owner, valueReference: { reference: "Practitioner/u-joshbot" } }],
    ...extra,
  }, space);
}

/** The SMART Imaging Access track: what a participant tested. Shows enableWhen and a repeating section. */
export function testReport(): Questionnaire {
  begin("sia-test-report");
  return form("sia-test-report", "SMART Imaging test report", "smart-imaging-2027-01-track",
    "Tell us what you tested against SMART Imaging Access. One report per system; you can come back and amend it.",
    [
      {
        linkId: "system", type: "group", text: "Your system", item: [
          { linkId: "system-name", type: "string", text: "System or product name", required: true },
          { linkId: "organization", type: "string", text: "Organization" },
          { linkId: "role", type: "choice", text: "What does it do?", required: true, answerOption: opts(["client", "Imaging client (requests studies)"], ["server", "Imaging server"], ["both", "Both"]) },
          { linkId: "auth", type: "choice", text: "Authorization flows", repeats: true, answerOption: opts(["app-launch", "SMART App Launch"], ["backend", "SMART Backend Services"]) },
          { linkId: "retrieval", type: "open-choice", text: "How images are retrieved", answerOption: opts(["wado-rs", "DICOMweb WADO-RS"], ["wado-uri", "WADO-URI"], ["zip", "Study download (zip)"]) },
        ],
      },
      {
        linkId: "example", type: "group", text: "The reference server's example study", item: [
          { linkId: "tried-example", type: "boolean", text: "Did you retrieve the example study from the reference server?", item: [help("tried-example", "The study the reference viewer opens first.")] },
          { linkId: "example-result", type: "choice", text: "Did it work?", enableWhen: [{ question: "tried-example", operator: "=", answerBoolean: true }], answerOption: opts(["yes", "Yes"], ["no", "No"], ["unclear", "Couldn't tell"]) },
          { linkId: "example-problem", type: "text", text: "What went wrong?", required: true, enableWhen: [{ question: "example-result", operator: "=", answerCoding: { code: "no" } }, { question: "example-result", operator: "=", answerCoding: { code: "unclear" } }], enableBehavior: "any" },
        ],
      },
      {
        linkId: "test", type: "group", text: "Test", repeats: true, item: [
          { linkId: "test-resource", type: "string", text: "Scenario or study" },
          { linkId: "test-outcome", type: "choice", text: "Outcome", answerOption: opts(["pass", "Worked"], ["fail", "Failed"], ["partial", "Worked with workarounds"]) },
          { linkId: "test-notes", type: "text", text: "Notes" },
        ],
      },
      { linkId: "readiness", type: "integer", text: "How ready is the guide for ballot, from 1 (not at all) to 5 (ready)?", item: [help("readiness", "Your overall impression after testing.")] },
      { linkId: "tested-on", type: "date", text: "Date of testing" },
      { linkId: "repo", type: "url", text: "Link to code or test results" },
      { linkId: "comments", type: "text", text: "Anything else the track leads should know" },
    ]);
}

/** The SMART Imaging Access track: an issue report that creates an issue in the SIA space on submit (extract mapping). */
export function issueReport(): Questionnaire {
  begin("sia-issue-report");
  const q = form("sia-issue-report", "SMART Imaging issue report", "smart-imaging-2027-01-track",
    "Report a problem found while testing SMART Imaging Access. Each submitted report becomes an issue in the **SIA** space.",
    [
      { linkId: "summary", type: "string", text: "One-line summary", required: true, maxLength: 200 },
      { linkId: "kind", type: "choice", text: "What kind of problem?", required: true, answerOption: opts(["cannot-connect", "Cannot connect or authorize"], ["wrong-data", "Wrong or missing data"], ["spec", "The guide is unclear or wrong"], ["slow", "Slow"], ["other", "Something else"]) },
      { linkId: "area", type: "choice", text: "Area", repeats: true, answerOption: opts(["auth", "Authorization"], ["discovery", "Discovery"], ["dicomweb", "DICOMweb retrieval"], ["fhir", "FHIR ImagingStudy"], ["viewer", "Viewer"]) },
      { linkId: "version", type: "string", text: "Guide version", required: true, item: [help("version", "The CI build date or the commit, e.g. 2026-12-17.")] },
      { linkId: "ig-url", type: "url", text: "Link to the server or client under test" },
      { linkId: "steps", type: "text", text: "Steps to reproduce", required: true },
      { linkId: "expected", type: "text", text: "What did you expect?" },
      { linkId: "actual", type: "text", text: "What happened instead?" },
      { linkId: "blocking", type: "boolean", text: "Is this blocking your testing?" },
      { linkId: "deadline", type: "date", text: "Deadline", enableWhen: [{ question: "blocking", operator: "=", answerBoolean: true }] },
    ],
    { extension: [{ url: EXT_FORM.owner, valueReference: { reference: "Practitioner/u-joshbot" } }, { url: EXT_FORM.public, valueBoolean: true }] });
  q.extension!.push(mappingExtension({
    space: "SIA",
    fields: [
      { target: "summary", linkId: "summary" },
      { target: "description", template: "Found testing against guide version {version}.\n\n**Steps to reproduce**\n\n{steps}" },
      { target: "type", value: "bug" },
      { target: "priority", linkId: "kind", map: [{ from: "cannot-connect", to: "asap" }, { from: "wrong-data", to: "urgent" }, { from: "spec", to: "urgent" }, { from: "slow", to: "routine" }, { from: "other", to: "routine" }] },
      { target: "labels", linkId: "area" },
    ],
    labels: ["from-form"],
    appendAnswers: true,
  }));
  return q;
}

/** Connectathon 44: a short feedback survey with numbers, several-answer choices, an open choice and a follow-up. */
export function feedbackSurvey(): Questionnaire {
  begin("cat44-feedback");
  return form("cat44-feedback", "Connectathon 44 feedback", "cat44",
    "Five minutes on how Connectathon 44 went for you. Answers are shown to the organizers as a summary.",
    [
      { linkId: "years-fhir", type: "integer", text: "Years working with FHIR" },
      { linkId: "attended", type: "choice", text: "How many Connectathons have you attended?", required: true, answerOption: opts(["first", "This is my first"], ["few", "2–5"], ["many", "6–10"], ["lots", "More than 10"]) },
      { linkId: "activities", type: "choice", text: "What did you take part in?", repeats: true, answerOption: opts(["testing", "Testing"], ["kickoff", "Track kickoff"], ["breakouts", "Breakouts"], ["report-out", "Report-out"], ["zulip", "Zulip discussion"]) },
      { linkId: "useful", type: "integer", text: "How useful was the event, from 1 (not) to 5 (very)?", required: true },
      { linkId: "hours-testing", type: "decimal", text: "Hours spent testing" },
      { linkId: "platform", type: "open-choice", text: "Where did your track coordinate?", answerOption: opts(["zulip", "Zulip"], ["zoom", "Zoom"], ["slack", "Slack"]) },
      { linkId: "again", type: "boolean", text: "Would you come again?", required: true },
      { linkId: "why-not", type: "text", text: "What would need to change first?", enableWhen: [{ question: "again", operator: "=", answerBoolean: false }] },
      { linkId: "change", type: "text", text: "What should change next time?" },
    ]);
}
