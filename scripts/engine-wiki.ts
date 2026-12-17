import { spaceToGroup } from "../src/model";
import { quarterBlock, schedule } from "../src/wiki/quarters";
import { markdownToSections, pageComposition } from "../src/wiki/model";

const agenda = [
  ["Specification feedback", "Date precision", "Examples and validation", "Open action items"],
  ["Search parameters", "Chained references", "Paging and sorting", "Search examples"],
  ["Questionnaire design", "Response validation", "Structured data capture", "Forms review"],
  ["Terminology bindings", "Value set versions", "Implementation guidance", "Publication review"],
  ["Cross-group reports", "Reconciliation", "Outstanding changes", "Next meeting"],
];

export function wikiSeed(): any[] {
  const days = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"];
  const minutes = agenda
    .map((topics, day) =>
      [
        "## " + days[day],
        ...topics.map((topic, i) =>
          [
            "### Q" + (i + 1) + " · " + topic,
            ...(!day && !i
              ? [
                  quarterBlock("wgm-fhiri", "2026-11-02-q1"),
                  "Feedback under discussion: FHIR-1.",
                  "Decision summary:",
                  "Follow-up owner:",
                ]
              : []),
            !day && !i
              ? "| Item | Owner | Status |\n| --- | --- | --- |\n| Date example | Drew Vale | Under discussion |"
              : "| Participant | Capacity | Present |\n| --- | --- | --- |\n| Drew Vale | Co-chair | [x] |\n| Sam Park | Co-chair | [x] |",
            "Agenda item: " + topic + ". Record decisions and remaining questions.",
            "- [ ] Confirm the next steps for " + topic.toLowerCase() + ".",
          ].join("\n\n")
        ),
      ].join("\n\n")
    )
    .join("\n\n");
  const common = { space: "community", author: "drew", date: "2026-11-02T14:00:00Z" };
  return [
    spaceToGroup({
      id: "cds", key: "CDS", name: "Clinical Decision Support",
      members: ["sam", "drew"], trackers: [], description: "", color: "#335599",
    }),
    schedule(
      "wgm-fhiri",
      "community",
      "November WGM",
      agenda.flatMap((topics, day) =>
        topics.map((title, i) => ({ id: "2026-11-0" + (day + 2) + "-q" + (i + 1), title }))
      )
    ),
    pageComposition({
      ...common,
      id: "meeting-notes",
      home: true,
      title: "Meeting notes",
      sections: [{ markdown: "Working group meeting minutes." }],
    }),
    pageComposition({
      ...common,
      id: "wgm-week",
      parent: "meeting-notes",
      title: "FHIR Infrastructure WGM minutes",
      sections: markdownToSections(minutes),
    }),
  ].map((resource) => ({ ...resource, meta: { lastUpdated: common.date } }));
}
