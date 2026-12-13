# Stoke FHIR R4 reference

Open `/reference` to browse the definitions that ship with this build. Search for `Task.businessStatus`, open the Issue profile and follow its binding to the workflow state ValueSet. To see how pages form a hierarchy, search for `parent-page` and open the Composition SearchParameter. Its FHIRPath points to the extension that carries the parent reference.

## Read from an agent

| GET path | Contents |
| --- | --- |
| `/reference/index.json` | Array of definitions with canonical URL, resource path, context, dependencies, HTML link and JSON link |
| `/reference/definitions.json` | R4 collection Bundle of all shipped conformance artifacts |
| `/reference/StructureDefinition/issue.json` | One resource, using the index entry's `json` link |
| `/fhir/metadata` | Live server capabilities |

An index entry's `targets` lists other Stoke canonicals found in that definition. Subscription topics use R4 Basic resources with cross-version extensions, so their resource paths differ from their topic canonicals.

The reference shares the definition builder with the HAPI publisher. It uses Stoke's bundled workflows and excludes instance labels. Use the server's installed resources to check local changes. For example, `GET /fhir/StructureDefinition/issue` retrieves the installed profile with its generated snapshot after publication. The reference supplies its differential.

## Offline checks

Run these commands from the repository root with Bun and installed dependencies.

```sh
bun scripts/reference.ts
bun test src/conformance
bun scripts/reference.ts --index
bun scripts/reference.ts --bundle
```

The last two commands emit JSON on stdout. All four work offline. The checks cover unique identities, links between Stoke definitions, differential roots and element IDs, fixed extension URLs, code counts and R4 FHIRPath compilation for custom searches. Full profile validation against the FHIR base package and server indexing behavior are outside these checks.

The server imports `src/conformance/reference.ts` and needs the repository's `src/` tree including `src/logo.svg`. It generates the reference on first use. No separate site build, external assets or server credentials are required. The existing `scripts/conformance.ts` command remains the database publisher and performs writes.

## Check a running local rehearsal

Start the seeded Stoke proxy and supply its loopback origin. Add `--demo` when the proxy offers ballot simulation and `--analytics` when it serves snapshot operations.

```sh
bun scripts/check-conformance.ts http://127.0.0.1:8798 --demo --analytics
```

This check reads the proxy's FHIR metadata and full agent guide, verifies operation names, canonical URLs and invocation scope, and compares the installed definitions with this build. It checks workflow terminology against installed workflows. Instance labels, generated narratives and server metadata can differ. Every profile and extension needs an installed snapshot. The proxy resolves its own OperationDefinition IDs because HAPI can answer a direct read from its built-in registry while returning the persisted resource by search. The check exercises both paths.

The script sends only reads and POSTs to FHIR `$validate`. It checks every installed tracker, field set and workflow in a rehearsal of up to 100 of each, plus one issue per populated tracker. It removes the identifier from a copy of one sample per profile and requires HAPI to reject that specific constraint. A warning count appears separately. Older Basic resources may lack generated narratives and a server without the SDC temporary code system can warn about form request codings. An error, a missing sample for a profile or an accepted invalid copy fails the run.

The operation inventory describes the proxy's custom operations, its validation passthrough and enabled analytics operations. It omits HAPI administration operations. The shipped reference includes the simulation-only ballot definition even if a particular proxy disables it. Use `/fhir/metadata` to discover enabled operations. The check never executes a workflow transition, publishes a page or issues a token. The operation definitions describe scope and side effects. The agent guide supplies request examples.
