---
name: stoke-import-review
description: Reuse reviewed mappings, inspect source changes and prepare the next private Stoke import.
---

# Review a Stoke refresh

Run from the Stoke checkout. Read [ingestion](../docs/ingestion.md) and [the active policy](../deploy/ingestion.json). Use `bun run ingest paths` to locate captures. Keep the Git-ignored `reconciliation/` pool private and backed up. Never commit the raw packet, contact fields, private IDs or decision logs. If the pool is missing, restore it from the previous approved import. Starting empty loses past decisions.

## Compare before changing anything

1. Freeze a consistent export. Choose a fresh name. Use `bun run ingest run NAME refresh` for refreshed source data and matching [Community inputs](../docs/community-build.md#durable-inputs). Use `sites` for the existing frozen snapshot. For a narrow iteration use `bun run ingest forms NAME`.
2. Compare the new report under `reconciliation/runs/NAME/` with the last accepted baseline. Work the additions, changes and stale decisions first. Distinguish an upstream deletion from a denied read, missed space, renamed source, collector error or partial capture. Preserve previous decisions when evidence disappears.
3. Record the source key, evidence, choice and reason in the appropriate private overlay. If a correction changes an existing decision, retain the earlier version and include the superseding evidence. Keep ambiguity explicit. Never use a guessed person link to grant access.

## Decisions by source

**Community.** Use [Community overlays](../docs/community-overlays.md). Inspect `review/delta.json` and `removed.json` alongside the full pending and held lists. Match stable Jira and Confluence account keys, directory and appointment evidence, then contributor history, affiliations and dates. Names alone are insufficient. A single person may have several simultaneous roles. Preserve past appointments. Review role authority separately from display. Use the checkpoint workflow to add decisions and select the next replay. A checkpoint copies the approved ledger without replacing previous history.

**Content.** Use [page and issue review](../docs/ingest-content.md). Compare `content.json` changes and missing IDs. Review added spaces and projects against the shared policy. Preserve withholding of page descendants. Keep comment exceptions specific to the source comment, issue and role. Do not infer a workgroup from an untriaged issue or the tracker's name. Copy the prior decisions file before recording any change.

**Forms.** Inspect `review.json` and `packet/review.ndjson`. Match the source storage page and form name. A second display page or the same local form name elsewhere is insufficient evidence. Compare the versioned definitions and response identifiers. For a split or move, verify the source bindings first. Review new generic families in `scripts/confiforms/families.ts` and add a fixture if the mapping is reusable. Never invent an answer to satisfy a newly required field.

For a request with competing responses, use the candidate's `collection` to find its rows in `packet/responses.ndjson`. Use `response` to retrieve each entry from `packet/QuestionnaireResponse.ndjson`. Compare the actual answers and source page, including dates, vote counts and attachments. A more complete superset can justify promoting a record. Two distinct requests or contradictory answers should stay available. Do not assume latest wins.

`reconciliation/confiforms/decisions.json` has `version` 1 and a `decisions` object indexed by collection. Copy the candidate's `page`, `name` and `fingerprint`. Add `preferredEntry` with the chosen source entry ID or `null` for no preference, and `reason` documenting why. Never copy the calculated FHIR response ID as the source entry. Record a new preference only after reviewing the full candidate set. A change to that set invalidates the preference and queues review. It never hides a response. Keep an unresolved case in the queue by leaving its decision unset.

## Check the result

Rebuild under a new name. Verify that the intended changes are the only differences. Inspect each audience independently, including ownership, counts, contacts and at least one multi-response view. Run the [independent forms check](../docs/confiforms-replay.md#reproduce-the-conversion). Advance the comparison baseline with `bun run ingest accept NAME` only when satisfied. Back up that baseline with the overlays and source receipts. Load each target site directly on the build host via `bun run ingest load SITE --install --run NAME` before packing the site database. Never send the raw reconciliation directory to either site.
