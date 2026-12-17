# Finding imported collections

Open [Forms → Collections](https://stoke.exe.xyz/forms?tab=collections). Choose a template to find related collections across versions. Enter terms from the collection, space and page together, such as [track corrections 27](https://stoke.exe.xyz/forms?tab=collections&q=track+corrections+27). The URL keeps the filters. Browser Back returns from a collection to the same search.

Open collections appear first. A Connectathon schedule title opens the event. Use **Responses and details** for the underlying records. For other collections, select the collection title to read its responses or the page link to see the original context. **Where used** links to individual controls and tables, including placements on other pages. **View template** shows the questions. The historical forms in the table below are closed. A participant's name in a response describes the entry and does not establish who submitted it.

## What the preview contains

The reviewed import has 21 collections in 13 families here, plus six Connectathon session schedules. The 21 collections have 267 completed responses in the public import. The counts below are for this snapshot. **Questions only** means the public package includes the questionnaire without the responses. **No visible responses** in the app can mean that or an empty source. The client cannot distinguish the two from an empty FHIR search.

| Collection | Wiki context | Public responses |
|---|---|---:|
| [Work group liaison](https://stoke.exe.xyz/forms?tab=collections&q=work+group+liaison) | [EST Liaisons](https://stoke.exe.xyz/pages/cf-37913546) and [Liaison Page](https://stoke.exe.xyz/pages/cf-48236211) use the same records. | 62 |
| [Working group meeting topic](https://stoke.exe.xyz/forms?tab=collections&q=meeting+topic) | The [WGM Topics Form](https://stoke.exe.xyz/pages/cf-48237064) also appears on the [Montreal](https://stoke.exe.xyz/pages/cf-40737665), [Atlanta](https://stoke.exe.xyz/pages/cf-58656235) and [Sydney](https://stoke.exe.xyz/pages/cf-66920675) pages. These pages share one collection. | 31 |
| [Track participation](https://stoke.exe.xyz/forms?tab=collections&template=cfm-f5675ab9cdd8f0fa1c93d821d3db3273) | Separate [Care Coordination](https://stoke.exe.xyz/pages/cf-80121834), [September 2020](https://stoke.exe.xyz/pages/cf-86972032) and [Connectathon](https://stoke.exe.xyz/pages/cf-97458454) sign-ups. | Questions only, questions only, 22 |
| [Patient corrections track participation](https://stoke.exe.xyz/forms?tab=collections&q=patient+corrections) | Separate sign-ups for Connectathons [26](https://stoke.exe.xyz/pages/cf-97471328), [27](https://stoke.exe.xyz/pages/cf-109546004) and [28](https://stoke.exe.xyz/pages/cf-123242004). | 16, 10, 2 |
| [CMS workshop survey](https://stoke.exe.xyz/forms?tab=collections&q=CMS+workshop) | [July 2023 BCDA, AB2D and DPC workshop](https://stoke.exe.xyz/pages/cf-161070665) | Questions only |
| [PIE frequently asked questions](https://stoke.exe.xyz/forms?tab=collections&q=PIE+FAQs) | [PIE FAQs](https://stoke.exe.xyz/pages/cf-42994757) | 6 |
| [Tooling catalog](https://stoke.exe.xyz/forms?tab=collections&q=tooling+catalog) | [Tooling Catalog](https://stoke.exe.xyz/pages/cf-281282863). Select a tool name in the response column for its full record. | 111 |
| [Vocabulary maintenance registration](https://stoke.exe.xyz/forms?tab=collections&q=vocabulary) | [Vocabulary Maintenance at HL7](https://stoke.exe.xyz/pages/cf-46892595) has separate reviewer and submitter registrations using the same questions. | Questions only |
| [Template numbering](https://stoke.exe.xyz/forms?tab=collections&q=template+numbering) | [Template Numbers](https://stoke.exe.xyz/pages/cf-66915894) | 3 |
| [Number assignment](https://stoke.exe.xyz/forms?tab=collections&q=number+assignment) | [Numbers](https://stoke.exe.xyz/pages/cf-82910231) contains two distinct collections. The imported form does not issue numbers. | 0 |
| [Number assignment history](https://stoke.exe.xyz/forms?tab=collections&q=number+assignment+history) | A separate register on [Numbers](https://stoke.exe.xyz/pages/cf-82910231). It contains the source's saved field values. | 1 |
| [Publication readiness](https://stoke.exe.xyz/forms?tab=collections&q=publication+readiness) | [H – Publication Request](https://stoke.exe.xyz/pages/cf-40740908) and [Submission](https://stoke.exe.xyz/pages/cf-42994465) have distinct checklists. The second also appears on the [planned balloting page](https://stoke.exe.xyz/pages/cf-40739263). | Questions only |
| [Publication extension request](https://stoke.exe.xyz/forms?tab=collections&q=informative+extension) | Three EHR-System profiles kept separate lists for [ePrescribing](https://stoke.exe.xyz/pages/cf-453928952), [Meaningful Use](https://stoke.exe.xyz/pages/cf-453928956) and [Public Health](https://stoke.exe.xyz/pages/cf-453928960). | 1 each |

## Connectathon tracks and sessions

A **track** describes what a team plans to test. Use **New track page** on [Connectathon 44](https://stoke.exe.xyz/p/hl7-fhir-connectathon-44/498537691) to create one. Joining a track records participation separately.

A **session** is a meeting on the event schedule. Open the [event schedule](https://stoke.exe.xyz/p/hl7-fhir-connectathon-44/498537691?sessions=1#sessions) or a track such as [Questionnaires](https://stoke.exe.xyz/p/questionnaires/504662088?sessions=1#sessions) and choose **Propose a session**. Pick a demo identity if prompted. A track page preselects its track. Select any other relevant tracks in the same proposal. Leave the date and times blank until you have a slot. Saving once puts the same proposal on the event and every selected track. Its author can update it.

The preview accepts proposals for Connectathon 44. Publishing a new track adds it to the event directory and proposal form. Edit **Track status** under **Properties** and publish the value **Cancelled** to close a track. Cancelled tracks stay in the directory and keep their existing sessions. The five earlier events have searchable directories and historical schedules.

## Other destinations

- Find publication requests and project scope statements under [Structured pages](structured-pages.md). The history of a project scope statement belongs on that page. A legacy collection link for its history opens the page's history view.
- See [ConfiForms replay](confiforms-replay.md) for the import rules. The browser gets the relationships from the collection Basic, Questionnaire, QuestionnaireResponse and Composition resources. Directory filters group templates by canonical URL, and each collection resolves the exact questionnaire version it uses.
