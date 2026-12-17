# Structured wiki pages

A structured page is a wiki page whose fields stay tied to a version of a questionnaire. It has one URL, one place in the tree, one comments thread and one publication history.

## Find a page

[Forms → Structured pages](https://stoke.exe.xyz/forms?tab=pages) lists published pages you can read. Search by title, space or template, or select **Pages using this template** in a page header. Opening a row takes you directly to the wiki page. The filters travel with the URL. Different versions of a Questionnaire with the same canonical URL share a filter. Each page keeps its exact version.

[QI-Core STU6 Publication Request](https://stoke.exe.xyz/p/qi-core-stu6-publication-request/218825996) is one such page. To look up its current answers, read the page. For the original import, choose **Templates**, open the imported template and expand **Imported responses**. Some original responses have no corresponding structured page, for example when one wiki page showed more than one response.

The FHIR search `Composition?structured-questionnaire:missing=false&type=wiki-page&status=final,amended&category:not=archived` lists published structured pages. Substitute `structured-questionnaire=Questionnaire/<id>` for the missing test to select one Questionnaire resource. A wiki template with a contained schema uses the original Composition template reference to group pages. Publishing a conversion to freeform removes the page from this search.

## Start or edit a page

- [Start an IG proposal](https://stoke.exe.xyz/pages/new?space=FHIR&parent=cf-66928708&template=cf-tpl-67272751), or start a track from a Connectathon event. The usual creation links select the field editor automatically.
- Choose **From a template → Structured pages** when creating a page, or **Create a structured page** on a supported active form. The picker offers ordinary forms with simple fields. Nested groups, branching rules, protected workflow forms and retired imports stay out of this picker.
- Open [Gender Harmony Project PSS](https://stoke.exe.xyz/p/gender-harmony-project-pss/51218242) or [QI-Core STU 6](https://stoke.exe.xyz/p/qi-core-stu6-extension-request/413053205) and choose **Edit**. Older forms with many questions initially collapse unanswered fields. Expand them to fill in additional details.
- Edit the title and answers in the tinted boxes. Questions and instructions stay on the page background. Select a prose answer to use the regular page toolbar. **Page outline** jumps to any question, revealing hidden empty fields when needed.
- Choose **Write** for formatted editing, **Markdown** to see and edit the markup in all prose answers, or **Preview** to read the whole draft. The setting affects only your view. Dates and choices keep their usual controls in both editing modes.
- Two editors can work in different fields or in the same passage. Everyone shares the draft, and either person can review and publish. Saving the draft or publishing a page never submits a survey, casts a vote or records an approval.
- Choose **Convert to freeform** to replace the fields with ordinary editable page text. This takes effect in the shared draft immediately. Review and publish to change what readers see. The current page then stops validating answers and no longer carries a working response. Earlier published versions remain available. A freeform page does not reconstruct fields from subsequent prose.

Use **Insert → Add a form** for an embedded form or a collection of separate responses on a general-purpose page. Existing wiki pages, minutes and embedded registers continue to use their existing editors.

## What is stored

Each structured Composition contains one QuestionnaireResponse with id `page-answers`. Its `questionnaire` canonical pins the form version. IG proposal and track templates supply a contained Questionnaire derived from the specific template revision. Their rendered headings preserve existing readers of track roles, scenarios and page properties.

The server checks the typed answers and the generated Composition sections together. Drafts can omit required answers. Publication checks required fields. In an imported document, an older choice outside today's options can remain only when it matches the archived answer. The page's access policy applies to its working answers. To inspect them, read the Composition and select the contained response. Standalone QuestionnaireResponse searches and historical collection reports continue to show the archived records.

The draft has one Yjs text shared by all fields. Agents use the [shared draft operation](../src/agent/draftGuide.ts) and can supply a field's `linkId` to restrict a quoted edit. The field markers are internal to the live draft. The app stores a readable projection and typed answers at the same revision.

The [ConfiForms installer](confiforms-replay.md#integration-plan-for-the-main-thread) makes the conversion from reviewed source records. It preserves page context. For project scope statements, select **Version → Form history** to open a save, compare answers with the next save or compare the latest save with the current page. Restoring answers to a draft using the same template keeps its title and surrounding text. [Try the CARIN example](https://stoke.exe.xyz/p/carin-consumer-facing-real-time-pharmacy-benefit-check-pss/51226733?activity=history). Replaying the package respects later edits and freeform conversions using the stable source response reference. No live source lookup is needed.

## Verification

Run `bun test src/wiki/structured.test.ts client/wiki/Passage.test.ts scripts/confiforms/install.test.ts` for the model and import examples. Run `bash scripts/engine-check.sh --workspace --mixed --page-form-browser` for the two-editor browser test with a disposable database. The [preview checks](../scripts/check-preview-imported-forms.cjs) compare freshly imported answers to the archived records before making edits.
