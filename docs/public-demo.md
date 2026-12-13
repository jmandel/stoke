# Public Stoke demonstration

The editable demo at [stoke.exe.xyz](https://stoke.exe.xyz/) runs independently of the tailnet. Anyone can select an identity. Changes, agent actions and votes in this instance have no official standing. Never enter confidential information. Treat every resource, including historical versions, as public.

## Release scope

The December 13 build uses 37 HL7 International work group spaces and eight product family or management spaces. [The reviewed keys](../scripts/public-spaces.ts) must also match current, included global spaces in the restriction-filtered export. The only additional Group is the Jira fallback for issues without a confirmed work group mapping. The four imported trackers are FHIR, HTA, UP and PSS. The application also provides demonstration workflows such as ballots.

The review covered the homepages and descriptions of the 146 initial candidates, with targeted checks of descendant pages. The source crawl used a signed-in account. The checks cannot guarantee that every piece of free text was intended for public release. The Board, internal finance, affiliates, accelerators and TSC are outside the selected set. TSC public access was unconfirmed. The source excluded restricted page trees. The public import also masks email-like account identifiers and explicit passcode patterns. It does not anonymize all prose or authenticate users.

The 45-space snapshot passed the source comparison for 31,062 pages and 55,308 Jira issues. It also includes 163 templates, 3,752 page comments, 715 PSS child links and 44,719 historical ballot link events. Conversion grades flagged 8,058 lossy pages and 3,633 untranslated Jira query tables. The input contained no attachment image bytes. Connectathons 21–44 have event pages in FHIR. Event 44 has interactive track tools. Events 1–20 are an index of defunct references. The [legacy wiki resolver](../src/port/legacyWiki.ts) uses unique normalized article titles and rejects ambiguous names, unrelated hosts and old edit URLs. It cannot reconstruct the old wiki's section anchors.

## Refresh procedure

Build in a clean disposable rehearsal stack, with its proxy stopped. This deletes the **local rehearsal** volumes including external Binary data. Never reuse a broader snapshot. Refreshing in place can retain excluded records in history or the search index.

```sh
STOKE_SPACES=public scripts/workspace.sh --rehearsal reseed
STOKE_SPACES=public scripts/workspace.sh --rehearsal check
```

Check the printed private summary for verified status. Compare its keys against the approved set and check the expected four trackers, imported counts and legacy links. Ship only the verified HAPI data and its matching Lucene index. Never copy the export databases, filters, logs or original conversion directories to the VM.

The first release used a stopped PostgreSQL 16.16 and HAPI 8.10.0 volume pair on matching x86-64 images. Use the [pinned overrides](../deploy/public.override.yml) with the base Compose file and [disk storage](../deploy/binary-disk.yml) as the last overlay. The VM uses project `stoke-public`, HAPI bound on loopback 8197, and the systemd `stoke` service on port 8000. Its public simulation settings include `NODE_ENV=production`, `STOKE_DEMO=1`, `STOKE_DEMO_BIND=::` and `PUBLIC_URL=https://stoke.exe.xyz`. This permits the public demo identity picker and disables outbound webhooks. Keep the import credential unset.

Include client, src, index.html, server.ts, package files, scripts/search-params.ts and docs/fhir-design.md in the application release. Test the agent guide and queries through a private preview before switching traffic. Check the space list, counts, full-text search, banner, page hierarchy, issue detail and both Connectathon views after the switch. Plan additional disk capacity or a separate staging host for the next full replacement. The current disk does not fit a second full snapshot alongside the active one.
