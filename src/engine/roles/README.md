# Database roles for the isolated engine

Use a dedicated PostgreSQL 16 database with fresh roles. The installer removes PUBLIC database and schema privileges, including temporary-table creation. Keep the database private to the service. This installation is for the native reader and the scoped workflow endpoint. The synthetic workspace proxy uses a broader set of internal writes.

| Principal | Responsibilities |
| --- | --- |
| Bootstrap administrator | Creates roles and database, sets credentials and grants SET membership. Leave it disconnected after setup. |
| Migration owner | Owns the schema. Initializes storage, installs event delivery and runtime grants, loads trusted data, manages registrations and authority facts, restores archives and rebuilds projections. |
| Reader login | Checks the projection generation and switches to `engine_reader` within read transactions. Use a trusted, already resolved access context. |
| Workflow login | Authenticates the bearer credential and resolves memberships before narrowing read access. Can create and advance Tasks and issue comments, increment a tracker counter, append workflow evidence, update corresponding terms, record receipts and outbox entries, and deliver pending notices. |
| `engine_reader` | NOLOGIN role with row policies on resources, revisions and active terms. Authority records are excluded even when supplied in the scoped read grant. |

## Install

Run the cluster bootstrap once, outside a transaction. If the cluster already has the required NOLOGIN `engine_reader`, omit its creation. Provision credentials separately through the database operator.

```sql
CREATE ROLE engine_reader NOLOGIN;
CREATE ROLE stoke_migration LOGIN NOINHERIT;
CREATE ROLE stoke_read LOGIN NOINHERIT;
CREATE ROLE stoke_workflow LOGIN NOINHERIT;
GRANT engine_reader TO stoke_read, stoke_workflow WITH INHERIT FALSE, SET TRUE;
CREATE DATABASE stoke_native OWNER stoke_migration;
```

Run the following once as `stoke_migration` against the new database, before allowing traffic. The installer checks for elevated role attributes, unexpected memberships and incompatible role names. It assumes a fresh database with no custom grants. Review upgrades to trigger functions with the migration, since replacing a function can change its execution privileges.

```ts
import { initialize, Engine } from "../store";
import { installEvents } from "../events";
import { ScopedService } from "../service";
import { installRuntimeRoles } from "./index";

await initialize(ownerDb);
await installEvents(ownerDb);
await installRuntimeRoles(ownerDb, {reader:"stoke_read", workflow:"stoke_workflow"});
// Load or restore as owner, then disconnect the maintenance process.
await ownerDb.close();

// In the service process, connect the pools using their respective logins.
const engine = new Engine(readerDb, base, files);
const service = new ScopedService(workflowDb, base, pepper, files);
```

## Upgrading the authority lookup

For an existing installation, check that only the dedicated workflow login holds the three `host_facts` SELECT policies. Apply [workflow-facts.sql](workflow-facts.sql) in one transaction as the migration owner before enabling indexed memberships or Community routing. The installer runs this same file on fresh databases. The migration retains the grantees and the separate `engine_reader` restriction.

The trusted workflow reads public Organizations, authority PractitionerRoles and their active practitioner reference postings, plus policy subjects. These checks run after the scoped read admits the issue. They return only eligible public destination references and names. Neither login gains permission to update an appointment or a policy.

## Upgrading for tracker intake

Fresh installations apply [workflow-intake.sql](workflow-intake.sql) after the authority lookup. For an existing installation, review the original `append_evidence`, `advance_task` and `append_revision` policies first. Confirm that only the dedicated workflow login holds these policies, that the `guard_workflow_update` trigger still guards that login and that the deferred revision foreign key is in place. Apply the file as the migration owner in one transaction before enabling filing. From the repository root with the dedicated database selected, run

```sh
psql -X -1 -v ON_ERROR_STOP=1 -f src/engine/roles/workflow-intake.sql
```

The migration retains existing grantees. It allows a live version-one Task outside authority scope. To advance a Basic, the prior revision must carry the single Stoke tracker coding. Its one nonnegative integer counter must increase by exactly one. The new image must retain the rest of the tracker, including workflow, field set, identifiers and extension order. Only the counter, version ID and last-updated timestamp change. The timestamp must match the recorded instant in the engine's UTC millisecond format. A pre-existing next revision cannot bypass this check. Other Basic updates, new Basic heads, authority writes, deletion and revival remain unavailable.

The trusted service decides who may file and binds the Task, answers, attribution and counter change into one command. The database checks each permitted write independently. It does not grant filing access or require the counter change to accompany a Task. Provision the protected tracker policy separately as owner. Exercise the workflow login against a disposable PG16 database with

```sh
bash scripts/engine-check.sh --focus src/engine/service/intake.test.ts src/engine/roles/index.test.ts src/engine/roles/intake.test.ts
```

## Trust boundary

Only the host constructs `engine.access`. Raw SQL clients could choose session settings, so keep both runtime credentials internal. The read login cannot resolve memberships independently. The workflow login can read credential hashes, cross-scope policy evidence, workflow dependencies and stored receipts. The application remains responsible for validating credentials, choosing the authorized issue, verifying preconditions and enforcing permitted transitions. The database prevents ordinary runtime writes to authority, registries, guard generations, stored history and inactive projections. It does not independently interpret a vote.

Two owner-executed triggers maintain the active index head and insert pending deliveries. Both use a fixed search path. Runtime credentials cannot create objects there. The workflow role can lock evidence and generation rows while a decision runs. Column grants and row checks prevent changing those protected rows. New projection values and outbox keys must belong to versions written by the same transaction. Bulk imports, file uploads, provisioning, arbitrary transactions and index maintenance need separate trusted paths.

Run `bash scripts/engine-check.sh` to exercise actual non-owner PostgreSQL connections in the disposable suite. The role test verifies scope filtering, a real decision and its idempotent retry, event delivery, transaction-local role reset and denied changes to protected state.

## Issue discussions

The [role installer](index.ts) also applies [workflow-comments.sql](workflow-comments.sql) with the dedicated workflow role. On an existing installation apply that file once as the migration owner in one transaction, replacing `@workflow` with the verified quoted workflow login after the workflow facts and intake policies are in place. Do this before routing issue discussions to the scoped service. The login may append a live Communication revision in its Task's audience. Edits preserve the sender and parent. The service checks the current participant and access to the issue inside each write transaction. Reader grants remain unchanged.

```sh
bash scripts/engine-check.sh --focus src/engine/roles/comments.test.ts src/engine/service/comments.test.ts
```

## Private contact records

The installer applies [contact-privacy.sql](contact-privacy.sql) on fresh databases. The policies exclude the reserved `identity-contacts` and `identity-cases` scopes from the workflow and reader roles. Workflow receipt access excludes both corresponding operation prefixes. The case path requires a fresh installation with the current scoped search functions, task counts and subscription triggers. Do not enable it on a previous schema by changing the contact policy alone. This prevents a direct SQL read of an acknowledgement from exposing a private address. Before loading contacts on an older installation, review existing grants and receipt policies, substitute the quoted dedicated workflow role for `@workflow` as in [the installer](index.ts), and apply the file once as migration owner in one transaction.

The [contact correction rehearsal](../service/README.md#correct-a-private-work-email) uses the isolated native workspace adapter with its broader trusted connection. Neither standard runtime login can serve that operation. Keep it disabled on ordinary endpoints. A deployment needs a dedicated stewardship writer and reviewed grants before enabling the capability. Never give the workflow login ownership or bypass privileges.
