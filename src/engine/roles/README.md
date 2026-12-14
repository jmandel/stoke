# Database roles for the isolated engine

Use a dedicated PostgreSQL 16 database with fresh roles. The installer removes PUBLIC database and schema privileges, including temporary-table creation. Keep the database private to the service. This installation is for the native reader and the scoped workflow endpoint. The synthetic workspace proxy uses a broader set of internal writes.

| Principal | Responsibilities |
| --- | --- |
| Bootstrap administrator | Creates roles and database, sets credentials and grants SET membership. Leave it disconnected after setup. |
| Migration owner | Owns the schema. Initializes storage, installs event delivery and runtime grants, loads trusted data, manages registrations and authority facts, restores archives and rebuilds projections. |
| Reader login | Checks the projection generation and switches to `engine_reader` within read transactions. Use a trusted, already resolved access context. |
| Workflow login | Authenticates the bearer credential and resolves memberships before narrowing read access. Can advance Tasks, append decision evidence, update corresponding terms, record receipts and outbox entries, and deliver pending notices. |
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

## Trust boundary

Only the host constructs `engine.access`. Raw SQL clients could choose session settings, so keep both runtime credentials internal. The read login cannot resolve memberships independently. The workflow login can read credential hashes, cross-scope policy evidence, workflow dependencies and stored receipts. The application remains responsible for validating credentials, choosing the authorized issue, verifying preconditions and enforcing permitted transitions. The database prevents ordinary runtime writes to authority, registries, guard generations, stored history and inactive projections. It does not independently interpret a vote.

Two owner-executed triggers maintain the active index head and insert pending deliveries. Both use a fixed search path. Runtime credentials cannot create objects there. The workflow role can lock evidence and generation rows while a decision runs. Column grants and row checks prevent changing those protected rows. New projection values and outbox keys must belong to versions written by the same transaction. Bulk imports, file uploads, provisioning, arbitrary transactions and index maintenance need separate trusted paths.

Run `bash scripts/engine-check.sh` to exercise actual non-owner PostgreSQL connections in the disposable suite. The role test verifies scope filtering, a real decision and its idempotent retry, event delivery, transaction-local role reset and denied changes to protected state.
