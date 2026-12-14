# Decision fixtures

Run `bun src/engine/decisions/index.ts` for one deterministic JSON document on stdout or import `await decisionFixtures()` from `./index`. Run `bun test src/engine/decisions` to verify the fixture. No database or credentials are needed.

The generator calls [Stoke's transition handler](../../workflow/server.ts) with in-memory reads and the [FHIR feedback workflow](../../workflow/hl7.ts). Both synthetic co-chairs have active terms. The preview captures the validated Task and answered form. The fixture assembles Provenance with Stoke's author and agent mapping. The [expected results](expected.json) are maintained separately. The fixture starts at the trusted application boundary, after transition validation. Production callers must never select their own provenance or permissions.

## Input to a store

- Load `seed` into a fresh isolated namespace. It contains the resources for this exercise, including `Task/feedback` at version 1. Use a separate namespace from the search fixtures. Treat every resource as public for these write tests.
- Each `submissions` member provides a stable request `key`, a Practitioner reference in `actor`, an optional delegated Device reference in `device`, a transaction `bundle` and the successful `expected` result. Bind idempotency to the caller, operation, key and request body. Reuse the same caller and key on retry.
- Submit each Bundle atomically. Its entries are a version-conditional Task PUT followed by two POSTs. Allocate the response and provenance logical IDs once. The expected version strings follow entry order, assuming the test store's sequential numbering. The FHIR client treats them as opaque.
- Before committing, resolve the transaction's response UUID. Pin both Provenance targets to the actual committed versions, e.g. `Task/feedback/_history/2` and `QuestionnaireResponse/<assigned-id>/_history/1`. Resolve the Provenance source entity to that same response. Keep the response subject as `Task/feedback` and retain its versioned Questionnaire canonical. Persist no transaction-local URNs. Return the locations and versions for all three writes.

## Independent runs

1. **Race.** Submit `change` and `competing` concurrently. Both are valid against version 1. Expect either to win and the other to fail its storage precondition with 412. The winner's expectations apply. No side effects from the losing request may survive. Verify only two Task revisions, one response and one Provenance. Retry the winner with identical inputs and require the same committed locations.
2. **History.** Reset to the seed. Commit `change`, `reopen`, then `revote`. Expect four Task versions, three responses and three Provenances. The reopening vote stays in its response while the current Task drops prior disposition and vote details. Revoting attributes the action to Drew and the delegating relationship to Device/scribe. Restart the store, resolve every historical target, and compare statuses, tallies, actors and versions with the expectations. A retry of the original request must never advance the Task again.

The fixture tests validate inputs and expected content. Concurrency, stale writes, idempotency, version rewriting and restart recovery must be verified in the store's integration suite.
