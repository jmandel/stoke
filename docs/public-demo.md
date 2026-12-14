# Public Stoke demonstration

The editable demo at [stoke.exe.xyz](https://stoke.exe.xyz/) runs independently of the tailnet. Anyone can select an identity. Changes, agent actions and votes in this instance have no official standing. Never enter confidential information. Treat every resource, including historical versions, as public.

See the [archive and import guide](confluence-history.md) for collection, offline coverage and file review.

## Release scope

The seed includes 37 HL7 International work group spaces, eight product family or management spaces and the Argonaut Project (AP). [The reviewed keys](../scripts/public-spaces.ts) must also match current, included global spaces in the restriction-filtered export. The only additional Group is the Jira fallback for issues without a confirmed work group mapping. The four imported trackers are FHIR, HTA, UP and PSS. The application also provides demonstration workflows such as ballots.

The review covered the homepages and descriptions of the 146 initial candidates, with targeted checks of descendant pages. The source crawl used a signed-in account. The checks cannot guarantee that every piece of free text was intended for public release. The Board, internal finance, affiliates, other accelerators and TSC are outside the selected set. TSC public access was unconfirmed. The source excluded restricted page trees. The public import also masks email-like account identifiers and explicit passcode patterns. It does not anonymize all prose or authenticate users.

The 45-space snapshot passed the source comparison for 31,062 pages and 55,308 Jira issues. It also includes 163 templates, 3,752 page comments, 715 PSS child links and 44,719 historical ballot link events. Conversion grades flagged 8,058 lossy pages and 3,633 untranslated Jira query tables. The input contained no attachment image bytes. Connectathons 21–44 have event pages in FHIR. Event 44 has interactive track tools. Events 1–20 are an index of defunct references. The [legacy wiki resolver](../src/port/legacyWiki.ts) uses unique normalized article titles and rejects ambiguous names, unrelated hosts and old edit URLs. It cannot reconstruct the old wiki's section anchors.

## Refresh procedure

Build in a clean disposable rehearsal stack, with its proxy stopped. This deletes the **local rehearsal** volumes including external Binary data. Never reuse a broader snapshot. Refreshing in place can retain excluded records in history or the search index.

```sh
STOKE_SPACES=public scripts/workspace.sh --rehearsal reseed
STOKE_SPACES=public scripts/workspace.sh --rehearsal check
```

Check the printed private summary for verified status. Compare its keys against the approved set and check the expected four trackers, imported counts and legacy links. Ship only the verified HAPI data and its matching Lucene index. Never copy the export databases, filters, logs or original conversion directories to the VM.

Use the [pinned overrides](../deploy/public.override.yml) with the base Compose file and [disk storage](../deploy/binary-disk.yml) as the last overlay. The VM uses project `stoke-public`, HAPI bound on loopback 8197, and the systemd `stoke` service on port 8000. Its public simulation settings include `NODE_ENV=production`, `STOKE_DEMO=1`, `STOKE_DEMO_BIND=::` and `PUBLIC_URL=https://stoke.exe.xyz`. This permits the public demo identity picker and disables outbound webhooks. Keep the import credential unset.

## Update the application on the existing demo

Use [the release script](../scripts/release.sh) to package a committed revision. It includes the Markdown sources for the agent and analytics guides. CI builds the server and maintenance scripts from the extracted archive to catch missing imports.

```sh
revision=$(git rev-parse HEAD)
bash scripts/release.sh "$revision" | gzip > "stoke-$revision.tar.gz"
```

Extract into a fresh release directory and run `bun install --frozen-lockfile`. Keep the existing HAPI volumes, analytics directory and simulation settings. Check installed definitions against the release with [the conformance check](../scripts/check-conformance.ts). The [feedback options](workflows.md#create-an-issue) live in HAPI and only need refreshing when the source list changes.

Before enabling [FHIR feedback permissions](workflows.md#who-can-change-fhir-feedback), check `Group/stoke-issue-admins`. A fresh demo seed includes Demo User. For an existing editable simulation, run `bun scripts/demo-admin.ts` against the intended local demo database (set `STOKE_REHEARSAL=1` for the isolated stack on 8197). The script only creates a missing group. The account picker makes these permissions available to any visitor who selects that identity.

Start a private preview on loopback with its own port and matching public URL. Forward that port over SSH and run the checks from the checkout with Playwright available.

```sh
export STOKE_ORIGIN=http://127.0.0.1:18080
node scripts/check-guide-links.cjs
node scripts/check-feedback.cjs --demo
node scripts/check-issue-pages.cjs
```

Stop the preview. Switch both the systemd service working directory and the analytics job’s `~/app` symlink to the release. Reload systemd and restart `stoke`. Repeat the checks with the public origin and verify the simulation banner, space list, counts, full-text search, page hierarchy and Connectathon views. Keep the previous release available to switch both paths back if checks fail.
