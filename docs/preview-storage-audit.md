# Where Stoke preview data lives

## R150 verification · 16 December 2026

Both sites passed independent physical restores from PostgreSQL 16.16. We verified the pre-upgrade backups, then ran the new package with each site's upgraded data. The [delivery checklist](stoke-delivery.md) tracks deployment separately.

| Restored source | Tasks | Compositions | DocumentReferences | Practitioners | PractitionerRoles | Organizations |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Woodear | 161,255 | 31,397 | 95,705 | 4,693 | 484 | 403 |
| stoke.exe.xyz | 161,255 | 31,398 | 95,705 | 4,693 | 483 | 402 |

1. Stream a separate PostgreSQL base backup with WAL and SHA-256 manifest from each source into a new, empty Docker volume. Verify with `pg_verifybackup` before starting recovery. Use an isolated network, then new local credentials and a loopback-only port. No production volume was mounted into either restored server.
2. Compare the per-scope counts and ordered body digests of restored Practitioners, roles, organizations, affiliations, Binary and identity records against each site's own live source. Both comparisons matched. The snapshots differ because these are separate simulations.
3. Apply the [one-time author import](engine-preview-reset.md) and picker marker to the copies. These are data upgrades after restore. The runtime received only the packaged code, dependencies, an empty data directory, operational settings and PostgreSQL. It had no directory, source export, author packet, object storage or analytics mount.
4. Run [history](../scripts/check-preview-history.cjs), [Community](../scripts/check-preview-community.cjs), [administration](../scripts/check-preview-admin.cjs), [issue links](../scripts/check-preview-links.cjs) and [read timings](../scripts/check-preview-reads.ts) against each loopback app. Both passed. Historical links for the [SMART Imaging minutes](https://stoke.exe.xyz/pages/cf-513540505?activity=history) opened the same Practitioner for an ordinary participant, Demo User and Demo Super Admin.

**Historical authors.** The installer mapped 83,269 of 95,530 versions using original source account keys and reviewed assignments. The other 12,261 retain their available display credits. Repeating the check reported zero further changes. The browser shows explicit failures and separate retries on FHIR reads. A forced-failure browser fixture at 390 and 1366 px saw no analytics history requests. The picker uses a FHIR tag to rank the default participant. That tag confers no permission.

**Uploaded files.** Both sites had zero Binary revisions at backup time. A separate packaged upgrade test uploaded a file through the old runtime, [migrated](../src/engine/blobs/README.md) verified legacy pointers and added a new upload. Both files survived a fresh workspace restore without an object directory. Native writes store base64 Binary data in PostgreSQL, increasing raw byte size by about one third before compression. This does not recover Jira or Confluence files absent from the original exports.

**Boundary.** The physical check covered the databases as captured. Regenerating analytics, live sockets, external sign-in configuration and unsaved browser recovery are separate from restoring persisted FHIR state. The following R144 findings are historical.

## Original audit · R144

**At R144, restoring PostgreSQL alone left Community incomplete.** The app required files that its database backup never contained. The two sites each run a native PostgreSQL database. A change of identity on one site keeps the same app and database. It changes which sources the app can read.

We reviewed the server, browser, reset and restore paths independently, then checked deployed settings, ran read-only queries on each live database, counted each installation's files locally and reproduced the behavior in Chromium. This was a dependency audit. We did not remove any files, restore a live site or change any user records.

## What a participant sees

| Read on both sites | Demo User | Selected chair account |
| --- | --- | --- |
| Community search for `mandel` | Membership column and co-chair information | Both disappear |
| `/api/member-directory` | 200 | 403 |
| `/fhir/Practitioner/$profile?id=cf-jmandel` | 200 | 403 |

1. [Native startup](../scripts/engine-demo.ts#L77) passes the same PostgreSQL connection settings to the bridge and [scoped service](../src/engine/proxy.ts#L55). The shell gets its accounts from PostgreSQL via [Practitioner/$directory](../server.ts#L1490).
2. [Two other routes](../server.ts#L2745) use [a separate file reader](../src/demoDirectory.ts#L112). It requires a selected member of `Group/stoke-issue-admins`. That requirement applies even to the redacted directory.
3. [Community](../client/Directory.tsx#L129) can build a plausible [account list without the directory](../client/communityDirectory.ts#L68). [Profile](../client/profileDetails.ts#L14) and [role](../client/profileRoles.ts#L189) readers turn some unsuccessful requests into missing information. [Wiki bylines](../client/wiki/Wiki.tsx#L54) check the literal Demo User ID twice. Changing one endpoint's permissions would leave other inconsistencies.
4. The [site builder](../scripts/engine-preview-site.ts#L63) checks account targets in a read-only transaction. Its `databaseVerified` result says those targets matched. It never installed the directory into PostgreSQL. The [browser check](../scripts/check-preview-community.cjs#L11) forced Demo User and compared the file-backed responses with the file export. Those checks could pass on both sites while the migration was incomplete.

## Confirmed differences

### Community and identity

Each site's encrypted `directory.bin` and key supply 1,063 person listings, 361 organization listings and 278 displayed role rows including board additions. A listing need not represent a unique person. Only 251 person listings carried a profile ID. The other 812 need reconciliation or stable identities of their own. Missing links alone cannot justify merging people.

Each site's `profiles/` contains an index and 273 enriched profiles. Of those, 263 IDs matched a native Practitioner and 10 did not. All 23 portraits were in files. There were zero portraits on the 3,860 current database Practitioners. Of 2,589 populated email and phone fields per directory, 2,589 carried the redaction marker publicly and zero did on Woodear. The checks counted fields without logging their contents. No profile redirects were present in either installed index.

Both databases had 56 Organizations, zero OrganizationAffiliations and 154 PractitionerRoles. The latter were 143 protected preview appointments and 11 simulated ballot roles. A displayed title and an appointment authorizing a workflow are different facts. The [shared transfer](../scripts/engine-preview-transfer.sh#L18) excludes protected work contacts and identity cases. Neither live site had rows in those two scopes. Correcting a native work contact cannot update a separate directory file.

The [source comparison](../scripts/preview-source-evidence.ts#L149) found 95,530 imported Confluence versions. 95,364 had display authors and none had a Practitioner author reference. The [importer](../scripts/source-revisions.ts#L68) stores the Markdown inline. Preserve original credits and add reviewed links where supported. A display name by itself is insufficient evidence of identity.

### Administration and review

Both sites had `Group/stoke-issue-admins` referencing Demo User and neither had `Group/stoke-space-admins`. [Space administration](../src/engine/access/admin.ts#L76) grants active Demo User operator powers in code. The [picker](../client/Palette.tsx#L47) takes its hint from [the issue admin group](../client/workspaceCatalog.ts#L24). This is a third decision separate from chair authorization for triage. Seed the intended operator membership in FHIR and show the effective grant. Keep the reviewed chair rule independent.

Optional [identity bindings](../src/engine/service/contact.ts#L18), [navigation approvals](../src/community/profileNavigation.ts#L58) and [repair plans](../src/community/sourceRepair.ts#L63) can depend on environment mappings and files. These options were off on both sites. Keep credentials and raw review evidence outside the product. Persist effective identity links and decisions in protected FHIR so a reviewer can see the same information that the application uses.

### Attachments

* **Originals.** The R144 source comparison counted 2,904 Jira attachments on 1,938 issues. One affected Task carried the unavailable-file notice. Five Task bodies contained the Jira attachment path. 7,449 wiki pages referenced Confluence attachment URLs and 50 referenced Jira attachment URLs. These counts do not establish which URLs resolve or which bytes are obtainable. No upstream availability test was performed.
* **Current storage.** Both sites had zero Binary rows and empty object directories. All 95,705 current DocumentReference content entries on each site included inline data. These include historical Markdown and cannot be counted as imported Jira attachments.
* **New uploads.** [BinaryFiles](../src/engine/blobs/index.ts#L97) replaces Binary data with a digest in PostgreSQL and writes the bytes to disk. The [workspace backup](../src/engine/blobs/index.ts#L134) copies referenced objects separately. An ordinary database backup would lose the bytes. Keep that backup path until the bytes and historical versions are recoverable from PostgreSQL.

## Other dependencies and their limits

| Area | What we found |
| --- | --- |
| Analytics | [Native extraction](../src/engine/analytics/index.ts#L105) rebuilds public DuckDB and Parquet data from PostgreSQL. [Built-in Library and ViewDefinition reads](../src/analytics/server.ts#L188) serve generated files. User-saved SQL Libraries use FHIR. [Chart recipes](../client/ChartBuilder.tsx#L75) are downloaded files with only temporary editor state. Make the snapshot date and download behavior explicit. |
| Wiki history | A failed or empty [DocumentReference lookup](../client/wiki/SourceHistory.tsx#L154) can display an analytics inventory derived from [FHIR List](../src/analytics/revisions.ts#L6). Distinguish an error loading versions from a successful lookup with only dates available. |
| Startup | [Default start](../package.json#L12), [example service](../deploy/stoke.service#L10) and [analytics service](../deploy/stoke-analytics.service#L13) still permit the older upstream path. Both live sites explicitly launch the native engine. The backend is chosen at launch. |
| Browser | Device settings, recent visits and searches, unsaved [draft recovery](../src/wiki/coedit.ts#L646) and transient cursors are local or in memory. Saved drafts, pins and saved issue views use FHIR. [Account avatars](../src/model.ts#L680) can reference external GitHub images independently of the imported portraits. |
| Engine | Indexes and authority projections derive from FHIR. [Receipts, outbox and delivery state](../src/engine/archive/README.md#L24) are operational PostgreSQL records. Schema definitions, workflow templates and ranking defaults ship as code. The audit found no additional writable workspace behind these mechanisms. |

## Evidence required to close the release gap

1. Load the approved import into each site's database. Use one Practitioner per reconciled identity, Organization for institutions and groups, PractitionerRole for affiliations and appointments, and OrganizationAffiliation for relationships between organizations. Distinguish reported titles from permission grants. Keep concurrent and historical terms. Store reviewed links without granting login or voting rights. Avoid placing private contact data on shell-visible [Practitioners](../src/model.ts#L656). Use the [protected role model](../src/engine/service/contact.ts#L57) and redact the public input before installation.
2. Restore each database independently into a clean runtime with only code and operational configuration. Exclude source archives, directory, profile and object folders, and previous analytics outputs. Regenerate indexes and analytics. Compare identities, membership, roles, photos, links, contact policy and original attachments to the independently reviewed input inventory. Include a new upload and retrieve its historical bytes. Record unavailable source files explicitly.
3. Exercise both an administrator and an ordinary participant in the same browser across an account switch. Compare Community, bylines, profiles, FHIR reads and search. Verify signed-out behavior. Force a denied request and a failed request. Neither should present a plausible partial result as complete. Test a role change, revocation and contact correction without rebuilding any files. Verify the operator roster and current tracker chair rules separately.
4. Repeat on Woodear and then the public site. Report each result independently. A deployment, a matching file export or an admin-only browser pass cannot establish this.

## How to reproduce the database checks

Use a read-only operator connection to each site separately. The following aggregate checks avoid printing contact values. Check the audience-specific input files separately on each host. Use [the existing source comparison](../scripts/preview-source-evidence.ts) for the import coverage numbers and [the site browser test](../scripts/check-preview-community.cjs) for its original baseline. Repeat the browser journey without forcing Demo User on reload.

```sql
BEGIN READ ONLY;
SELECT kind, scope, count(*) FROM resource
WHERE NOT deleted AND kind IN ('Practitioner','PractitionerRole','Organization',
    'OrganizationAffiliation','DocumentReference','Binary')
GROUP BY kind, scope ORDER BY kind, scope;

SELECT count(*) AS practitioners_with_photo
FROM resource r JOIN revision v ON v.key=r.key AND v.version=r.current_version
WHERE NOT r.deleted AND r.kind='Practitioner'
  AND jsonb_array_length(coalesce(v.body::jsonb->'photo','[]'::jsonb)) > 0;

SELECT key, scope FROM resource WHERE NOT deleted
  AND key IN ('Group/stoke-space-admins','Group/stoke-issue-admins');
SELECT scope, count(*) FROM resource WHERE NOT deleted
  AND scope IN ('identity-contacts','identity-cases') GROUP BY scope;
ROLLBACK;
```
