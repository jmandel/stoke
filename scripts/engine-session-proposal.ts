import { propExtension, typeProp } from "../src/blocks/properties";
import { trackTemplateId } from "../src/connectathon/pages";
import { TRACK_EVENT } from "../src/connectathon/model";
import { pageComposition } from "../src/wiki/model";
import { scheduleLink } from "../src/connectathon/schedule";
import { proposalTemplate, proposalCollection } from "./confiforms/proposals";
import { archiveCollection } from "./confiforms/package";
import { NS } from "../src/model";

export function sessionProposalSeed() {
  const id = "cf-form-" + "a".repeat(32);
  const directory = {
    event: "cf-498537691",
    zone: "America/New_York",
    tracks: { "1": "test-track", "2": "other-track" },
  };
  const page = (key: string, title = key) => ({
    ...pageComposition({ space: "community", id: key, title, author: "drew", sections: [{ markdown: "Example" }] }),
    extension:
      key === directory.event
        ? [
            {url:NS + "/StructureDefinition/parent-page",valueReference:{reference:"Composition/ct-parent"}},
            propExtension(typeProp({ label: "Connectathon number", type: "text" }, "44")),
            { url: scheduleLink, valueReference: { reference: "Basic/" + id } },
          ]
        : [{ url: TRACK_EVENT, valueReference: { reference: "Composition/" + directory.event } }],
  });
  const source = {
    resourceType: "Questionnaire",
    id: "cfm-session-test",
    title: "Demo session",
    url: NS + "/Questionnaire/cfm-session-test",
    version: "1",
    status: "retired",
    item: [
      { linkId: "sessiontitle", type: "string", required: true },
      { linkId: "speakers", text: "Speakers", type: "string", required: true },
      { linkId: "description", text: "Description", type: "text" },
      {
        linkId: "tracks",
        type: "open-choice",
        repeats: true,
        required: true,
        answerOption: [
          { valueCoding: { code: "1", display: "First" } },
          { valueCoding: { code: "2", display: "Second" } },
        ],
      },
      { linkId: "tracktype", type: "string" },
      { linkId: "date", text: "Date", type: "date" },
      { linkId: "timestart", type: "time" },
      { linkId: "timeend", type: "time" },
    ],
  };
  const template = proposalTemplate(source, directory)!;
  template.useContext![0].valueReference.reference = "Group/community";
  const basic = proposalCollection(archiveCollection(id, 498537691, source), template, directory);
  const trackTemplate = pageComposition({
    id: trackTemplateId(directory.event),
    space: "community",
    title: "Track page",
    type: "wiki-template",
    author: "drew",
    sections: [
      { code: "summary", markdown: "Brief summary" },
      { title: "Properties", code: "properties", markdown: "- Leads: Someone" },
      { title: "Description", code: "description", markdown: "Description here" },
    ],
  });
  return [
    trackTemplate,
    pageComposition({id:"ct-parent",title:"Connectathons",space:"community",author:"drew",sections:[{markdown:"Events"}]}),
    page(directory.event),
    page("test-track", "First"),
    page("other-track", "Second"),
    source,
    template,
    basic,
  ].map((resource) => ({ scope: "public", resource }));
}
