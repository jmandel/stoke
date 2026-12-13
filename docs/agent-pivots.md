# Agent guides and prompts

Choose **Agent** on a page, issue or analysis to copy instructions for an external agent. The prompt supplies the current object, the relevant operations and links to the corresponding guide sections. A read-only handoff needs no token. For changes, grant the narrowest useful scope and keep credentials out of shared conversations. See [permissions](security-model.md#what-an-agent-can-change).

## Where instructions come from

| Information | Source |
| --- | --- |
| Endpoints and section IDs | [Guide generator](../src/agent/llms.ts) and [section registry](../src/agent/llms-sections.ts) |
| Architecture, resource mappings, forms and query limits | Named sections of [the FHIR resource map](fhir-design.md) |
| Change permissions | The [resource rules](security-model.md#which-changes-are-allowed) and the running proxy's list of writable types |
| Query examples, search parameters and subscription topics | The query compiler, [installed parameter definitions](../scripts/search-params.ts) and [topic registry](../src/live/topics.ts) |
| Available conformance resources and event pages | Reads against the current FHIR server |
| Context for an individual task | [Workspace prompt builders](../src/agent/prompts.ts) and [analytics prompts](../src/agent/analytics.ts) |

Start with `/llms.txt`. Use `/llms-full.txt` for the full reference or `/llms-full.txt?section=mapping` for one section. A section ID is an API identifier. Changing its display title should leave links intact.

## Changing shared documentation

Edit the source Markdown once. The [block registry](../src/agent/guideBlocks.ts) identifies the exact level-two headings used in the guide. Subheadings and examples travel with the section. Keep shared prose self-contained because the agent may receive only that section. When renaming a heading, update the registry and links together. Include the source files in the application release.

Use the section registry and its typed URL helper for new prompts. When an instruction depends on a list of operations, fields or topics, derive it from the implementation when possible.

## Verification

The [documentation workflow](../.github/workflows/documentation.yml) runs on pushes and pull requests. To check locally, run `bun run check:docs` from the repository root. The checks validate local links and heading targets, required source sections, generated guide sections, query examples and prompt references. Run `bun run typecheck` for typed dependencies. With the local demo running and browser dependencies installed, run `node scripts/check-guide-links.cjs`. It requests every served section, parses linked catalogs and opens linked screens in Chromium. Set `STOKE_ORIGIN` to check a different instance.

These checks cannot verify that every statement matches runtime policy. When changing permissions or workflows, update the corresponding behavior tests and compare the guide with the result of an allowed and a denied operation.
