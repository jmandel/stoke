# Can Stoke run entirely in a browser?

**Proposal for Neon.** Spike a static, resettable Stoke demo that runs the actual FHIR service and PostgreSQL database on the visitor’s device. Correct results, permission behavior and a workable experience matter more than speed. Start with a small, realistic dataset that is safe to distribute in full.

## Why this looks plausible

[PGlite](https://pglite.dev/docs/about) compiles PostgreSQL to WebAssembly. Its [extension catalog](https://pglite.dev/extensions/) includes pg_trgm and pgvector. A [worker](https://pglite.dev/docs/multi-tab-worker) can keep database work off the UI thread and serialize requests across tabs on one connection.

On 15 December 2026, an in-memory smoke test under Node loaded PGlite 0.6.3 (PostgreSQL 19.0 WASM), its bundled pg_trgm and @electric-sql/pglite-pgvector 0.1.3. It ran Stoke’s unmodified [base schema](../src/engine/schema.sql) after creating engine_reader, then inserted one public and one restricted Task with matching revisions. Three transactions used SET LOCAL ROLE engine_reader and transaction-local engine.access grants. Public → both scopes → public returned exactly A → A and B → A. Vector distance between [1,2] and [4,6] was 5. Trigram similarity of identical strings was 1.

That test supplied grants directly. It leaves the complete schema, identity and role resolution, application workflows, browser execution, durability and realistic vector retrieval unverified. Stoke’s native test baseline uses PostgreSQL 16.

## Suggested experiment

1. **Reuse the engine.** In an isolated checkout, run [initialize](../src/engine/store.ts) including [all projections](../src/engine/generations/index.ts) and the [runtime roles](../src/engine/roles/README.md). Put a small adapter around Bun SQL, crypto, SQL assets and request handling. Keep the same FHIR compiler, policy resolver and write logic. Record every incompatibility and any changes needed in shared code.
2. **Compare identical fixtures.** Run the same requests against native PostgreSQL and PGlite, then repeat in a real browser worker. Start with the [R4 audit](engine-r4-review.md) and authorization tests. Compare IDs, counts, order, includes, pagination, errors and committed state. Check Unicode folding, timestamps and rollback. Report skipped tests explicitly.
3. **Exercise permissions end to end.** Switch users, change group membership, revoke a grant between pages, retry a denied write and confirm the next request has no residual privileges. Include private spaces and trackers, delegated access, chained search, facets, admin changes and ballot signup. Check current_user and effective privileges inside each transaction. Any requirement to run normal requests as owner or superuser is a blocker.
4. **Exercise discovery.** Seed public and restricted passages with known vectors. Include a hidden nearest neighbor. Compare exact authorized top-k with native results before trying approximate indexes or hybrid ranking. Test an offline query encoder compatible with the seeded embeddings. Measure model download separately.
5. **Show a usable demo.** Serve static assets and a prebuilt snapshot. In Chromium desktop and Android, disconnect after loading, browse minutes, search issues, publish an edit, reload, switch identities and reset. Check two tabs and interrupted writes. Record bytes downloaded, peak memory, time to first usable screen, interaction latency and persistence behavior.

**Trust boundary.** Anyone who controls the browser can inspect its entire database. Use synthetic restricted records and public-safe content only. Preserve all application authorization checks. A single local connection cannot establish production isolation between independent server logins or multiuser concurrency.

**Return to the main thread** with a reproducible prototype, pinned versions, native versus browser results and a recommendation. Have an independent reviewer reproduce the permission and vector checks before integration. Keep this experiment off the live demos.
