# A QuestionnaireResponse as a collaborative page

The integrated editor is described in [Structured wiki pages](structured-pages.md). The instructions below cover the original local experiment.

## What to try

Open the same SMART Imaging Access proposal in two browser windows. Put one cursor in **Scope of coverage** and the other in **Implementation plans**. Type in both, then move both cursors into the same paragraph. Change the sponsoring group in one window while the other editor keeps writing. Review the combined changes, publish once, and inspect the resulting FHIR response.

The example is fictional working copy for a local experiment. It carries no approval or publication authority. Anyone with access to the Woodear experiment can edit it. Use sample data only.

## How it should feel

The screen opens on a document, immediately ready to edit. A compact Stoke header shows who's here, whether changes have reached storage, and a single **Review changes** action. The page title, group picker, paragraph editors and date appear in reading order. White space and headings group related questions. Prose looks like prose. A shared formatting bar operates on the current passage. A remote caret has the editor's name and color. When someone is using a picker, their name appears beside that field instead. A person has just one active location on the page.

A template designer chooses each question's type and position once. Authors can write freely inside the Markdown areas without managing placeholders or special fences. The field label belongs to the template and cannot be accidentally deleted while editing an answer. Required unanswered questions can remain in a draft. Show what needs attention before publishing. A read-only view should make it easy to see the last published version while the team keeps writing.

## What holds it together

- One pinned R4 Questionnaire describes the order, groups, required fields, choices and editor hints. A Markdown answer is a text item with a Markdown rendering hint. A sponsor is a reference. Dates remain dates. Each answer has a stable linkId within the template.
- One page URL opens one shared session. A single Yjs document carries an independent Y.Text per narrative field. Relative positions keep other people's cursors anchored as paragraphs change. Typed controls use guarded updates. If two editors act on the same old value, show the collision and let the second editor decide.
- A checkpoint saves the complete in-progress QuestionnaireResponse and collaboration state together. The response is the queryable content. Collaboration state allows reconnecting clients to merge text without replacing other answers. Cursor locations are ephemeral.
- Review compares saved answers with the published response, by question. Publishing promotes the reviewed snapshot only. A change during review requires a fresh look and preserves everyone's work. Publishing keeps the editing session open.
- An agent edits a named passage by stable linkId, unique original text and replacement against a reviewed revision. Its changes use the same shared draft. It has no need to reconstruct the page or publish it.

## Boundaries

This experiment uses a separate local PostgreSQL store, example identities, a fixed template and a small collaboration service. It exercises a page's editing lifecycle in isolation. It does not modify the live wiki, directory, imported history or Stoke's access policies. For integration the normal Composition would anchor the URL, permissions and comments and pin the corresponding response revision. The native FHIR engine would own both resources and their publication transaction. Template upgrades, repeating groups, full wiki widgets and production agent authorization are outside this spike.

## Running experiment

[Open the page on Woodear](https://woodear.angler-snares.ts.net:8797/p/imaging). Use **Open second editor** for a second identity, or **Copy link** to use another device on the tailnet. Choose **New sample page** for a separate copy of the example. On a narrow screen the tools follow the document, and the two-window icon in the header opens a second editor.

**FHIR data** shows the saved draft, published response and template. **Try agent edit** sends a real FHIR Parameters request to the local experiment. The highlighted passage shows where the edit landed. The sample operation has no AI dependency. It checks the draft revision, linkId and exact quote. In this demo, publication means saving the current completed response in the experiment's database. It does not send anything to HL7.

The source is in [lab/questionnaire-page](../lab/questionnaire-page). From the repository root, run `node lab/questionnaire-page/check.cjs` to exercise the running demo with two Chromium windows on an isolated sample page. The Woodear user service is `stoke-qr-page.service`, proxied from the tailnet to loopback port 8797. It uses the isolated `stoke-qr-page` PostgreSQL container and volume `stoke-qr-page-data`. The server bundles the client on startup. Start the container before the service after a host reboot.

The demo keeps the latest draft and latest publication. Unsaved text survives a connection interruption while the tab stays open. Wait for **Draft saved** before closing the tab. Only the sample reference choices resolve to display names here. Real directory lookup, full revision history and offline storage after closing the browser would need native integration.
