# Connectathon pages

Open the event page in the FHIR space to find its tracks. A lead creates a child page from the event template. The page identifies the event even if someone later reorganizes the tree. A track has no independent space key.

## Running a track

1. Describe the goals, roles and scenarios on the page. Publish the draft to share the revision.
2. Participants use the track's sign-up form. An account is required. The sign-up records the participant's answers against the track.
3. Use ordinary wiki editing for updates during the event. Put the report on the track page, link a separate report or contribute to an event-wide page. There is no mandatory approval or reporting transition.

## FHIR representation

The event, template and tracks are Compositions. The [page model](../src/connectathon/pages.ts) derives a participation Questionnaire from the track. A sign-up is a QuestionnaireResponse with the track Composition as subject. Use the form associated with the track. An agent can read the current event directory and creation instructions at `/llms-full.txt?section=connectathon`.

The [public demo](public-demo.md) distinguishes imported historical pages from events with interactive participation tools. See the [import checks](workspace-build.md#check-the-import) for verification.
