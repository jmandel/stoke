# What is the searcher trying to do?

These are hypotheses about five roles, not five interviewed people. The sampling unit is a task. Each row in the deck is one job with two plausible attempts. The second attempt could be a reformulation, a scope change or a switch to more precise vocabulary. Score both independently. Never give the first attempt credit for succeeding on the second.

Each JSON row has the form `[persona, topicFamily, intent, usefulGroup, situation, successEvidence, attemptA, attemptB, surface?]`. The surface defaults to the masthead. Use the real issue compiler for `workbench`. The array position gives a stable task number within a frozen split. Do not shuffle the source. Use the full public import, Chicago time on December 14 2026 at 11 am. Explicit spaces restrict the ordinary query. An unscoped query starts outside a space. Use a public reader with no recent clicks or author boost.

Only the raw attempt and the surface go to retrieval. Never reveal the expected group, persona, desired answer, scoring rule, counterpart query or known IDs unless typed. Run normal groups and apply real space-to-workgroup mappings. Keep the first visible page of every group and the complete workbench page. Time first useful group, completion and errors separately. A backend-only lexical test cannot stand in for the full app. Label missing capabilities and unsupported surfaces.

## Before choosing a ranking rule

1. Write down why each persona needs a result, what they may know and the consequence of a misleading high hit. Check the relevant public source records. Capture examples that contradict your initial model.
2. Evaluate the same attempts across arms. Blind the arm labels and preserve visible order. Review the full first page in each useful group, including snippets and context. Record the first actionable rank, ambiguity, duplicates, coverage, misleading results, effort (easy, scan, difficult), and evidence (rank and public ID). Unrelated groups incur no penalty.
3. Score 3 for a clearly actionable destination or useful coverage of distinct records, 2 for usable partial evidence, 1 for a clue requiring more work, 0 for no useful lead. Flag unavailable content separately from retrieval failure. Incorrect IDs, broken filters, visibility violations and request errors need separate counts. No relevance gain compensates for a failed permission or exact constraint.
4. Summarize by role, intent, search surface, scope and attempt. Count a repeated topic once in uncertainty estimates. Report paired wins, ties, losses and regressions with examples. Equal sampling is for coverage. Do not infer traffic shares, user priorities or adoption from this mix. Compare alternatives under different plausible workloads and state where the decision changes.

## Sources and traps

On the local import, FHIR-I includes regular minutes, SDC, workflow, IG authoring, SMART imaging and WGM material. Check Dec 7 record 513542178, the issue FHIR-52952 inside it and the SDC record 515408843. A long page can contain one valuable explanation of UID coercion (506659657). A compact publication page (510232189) records a form that was not imported. The same pasted title appears in two tasks on purpose. A link can fully solve one and leave the other unanswered. FHIR-59744, FHIR-59747 and FHIR-56044 describe different problems involving bundles. Do not collapse them into a single relevance criterion. Some issues have identical summaries but apply to different artifacts. Inspect their context.

Use complete public FHIR-I, cross-space and issue material. Count eligible and indexed records by surface and disclose differences between snapshots. Keep unrelated high-scoring content as realistic distractors. Never limit scoring to a curated set of source examples. Keep result packets private. Keep the original frozen evaluation and its holdouts separate. The development deck may inform tuning. Validation jobs stay outside the tuning workspace until the variants and evaluation rules are frozen.

## How to extend the sample

R78 contains eight jobs per role. Five are for development and three for later validation, with both attempts of a job always together. The 25 development jobs cover six navigation tasks, seven decision or discussion traces, five diagnoses, four comparisons and three queues. Their 50 attempts include 26 global searches, 17 single-space searches, one multi-space search and six workbench queries. Evidence about multi-space use is particularly weak.

1. Sample tasks before phrases. Prefer an observed trigger such as a meeting follow-up, a proposal, a queue or a failed interaction. Ask a practitioner what they know at the start, what they would type, and what result lets them stop. Record provenance and consent for real research separately. Label authored scenarios as hypotheses. Do not collect private search logs.
2. Inventory full collections. Keep every eligible record and distractor in the chosen snapshot. Check coverage by space, workgroup, tracker, date, status and resource type. Include material that failed to import and cases where a careful answer is “insufficient evidence.” Mark when the expected evidence was mined from a known result. Include symptom-first tasks where it was not.
3. Mix terse terms, exact identifiers, pasted titles, partial dates, acronyms, alternate spellings, ordinary language and precise filters. Include failed reformulations. State the decision, plausible near misses and minimum evidence before running. Have a second reviewer challenge language that only an index author would type.
4. Hold out whole families including near duplicates, aliases, dates from the same series, and shared source records where possible. Review overlap manually. The structural test detects exact normalized repeats and family reuse only. Version new samples separately and freeze checksums before retrieval. Keep all previous misses and superseded labels for audit. Do not tune or select a variant after seeing validation results without reserving a fresh test.
5. Review with people from the relevant roles before treating an agent preference as user evidence. Resolve disagreements by checking the destination and documenting what was visible before the click. Track the alternative interpretations. Count an unavailable capability separately from a pair of equivalent rankings.

## Run and review privately

From the repository root, prepare a disposable journey clone as described in the capacity experiments. Supply its connection through STOKE_CAPACITY_CLONE. Use a private output location outside the repository.

```sh
umask 077
jobs=scripts/engine-discovery/jobs
bun test "$jobs"
bun "$jobs/run.ts" development > "$private/baseline.jsonl"
bun "$jobs/review.ts" "$private/review" "$private/baseline.jsonl" "$private/candidate.jsonl"
```

The candidate is a second run of the same input on the same clone with the other implementation. A single run is also supported. The packet builder checks clock, counts, deck, index state and attempt order. Restrict writes on the clone during comparisons. These checks cannot detect all edits to an existing resource. Use an immutable snapshot for final comparisons. Each packet preserves group and result order and shuffles variant labels independently for each attempt. Give reviewers only packet.json. Keep key.json and timing logs separate until ratings are locked. Distribute only people.json, development.json and this protocol to tuning workers. The validation file is visible in the parent workspace, so this is a procedural holdout.

The runner exercises the real query builder and grouped search against an in-process engine, with a warm calendar. Timing excludes network, browser rendering and sign-in. The calls field counts engine search calls, excluding calendar and initial context. Group arrival measures the first nonempty batch, which may change before completion. Use browser and load runs for latency claims. See [R78 observations](../../../docs/engine-discovery.md#r78--search-by-role-and-task).

## Known-title diagnostics

[Title recall](title-recall.sql) asks a narrower question than the human review. Can a reader find a particular imported public page or issue after changing one part of its title? Run on a disposable generation 15 PostgreSQL 16 capacity database with a `journey_` name. Supply the database connection through the usual PostgreSQL client environment. Keep the log in private storage.

```sh
umask 077
psql -X -q -A -F, -f scripts/engine-discovery/jobs/title-recall.sql > "$private/title-recall.log"
```

The script selects the active generation in a repeatable-read transaction, switches to the public reader, creates temporary tables and rolls back. It needs permission to select the build identity and switch to `engine_reader`. It prints the definition, stamp and aggregate results. Run comparisons against the same unchanged copy. No human assessment split is read.

* Four cohorts cover FHIR issues, other issues, minute titles containing the word “minutes” and other pages. All matching imported titles on the corresponding surface compete. Sample up to 64 distinct keys per cohort and perturbation with the fixed R118 ordering. A document can occur in different tests. These counts do not estimate traffic.
* Compare a transposition, dropping a final s, a controlled abbreviation and a vocabulary substitution. The latter two use the same pairs to generate and undo edits. They measure recoverability **given the mapping**. The pairs are hypotheses. Some have different meanings. Dropping an s also changes some singular words. The fragments retain the edited phrase and at most one neighboring word on each side.
* The baseline uses the native substring title finder with normalized input and newest-first ordering. Keep every result in the same position. Append candidates only into vacant positions up to ten. Score each tier by PostgreSQL proximity rank with deterministic date and key ties. The script rejects any changed baseline prefix.
* `clean` counts unaltered target hits. `literal` counts target hits on changed input before suggestions. `empty` counts attempts with no baseline results. `rescued` counts those empty attempts where the target reached the first ten. Each `added_*` column counts the first tier to supply the target. `final_hits` includes literal results. `first_hits` counts the target at rank one.
* The alternative tiers are simple full text, English stems, adjacent swaps for absent words, reviewed-in-test vocabulary pairs, then swaps of words observed in one or two titles for words observed at least twenty times as often. This last threshold is exploratory. The separate “mintues” probe and the four legitimate-word controls are outside the samples.

These are SQL retrieval diagnostics. They omit the app's scope parser, meeting date handling, other result groups, network, rendering and personalization. They cannot measure the usefulness of the other nine hits, real query intent, private-space behavior or interactive latency. Keep the [human review protocol](#before-choosing-a-ranking-rule) independent.
