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
