# Space administration in the native workspace

Open **Spaces → Space directory → Manage spaces** or visit `/admin/spaces`. The directory checks capabilities for the current account. The server rechecks authorization on every request. This feature is wired to the native rehearsal adapter. HAPI workspaces do not have this route.

| Mode | Available actions |
| --- | --- |
| Native public demo | Demo User can create public spaces and see their visibility. **Members & terms** opens work group appointments under the existing issue administration rules. |
| Native mixed demo with `STOKE_ENGINE_MIXED=1` | Also create restricted spaces and change read access. A new space defaults to restricted with the creator as manager. Scoped reads apply to resources stored in that space's database scope. |

In mixed mode an operator can switch an empty standalone space created here between Public and Restricted. This moves every root revision and its indexed terms together, including inactive index generations. Imported spaces, spaces with trackers and spaces with linked content need a migration covering their content and history. The server checks for dependencies again on save. Making a space public also exposes previous revisions of its root.

A new space starts without a tracker. Restricted pages and attachments support reading. The editor, presence and public view tracking are disabled there until private authoring is supported. The Group search result carries an advisory restricted marker in Bundle entry search metadata. Authorization is enforced by the server independently of that marker.

The **Groups** tab lets an operator create and edit reusable groups of up to 500 active practitioners. Empty groups grant no access. Removing someone removes only that path to access. A separate personal, role or group grant may still let them read the space. Membership and co-chair authority come from their own trusted sources.

Demo ballot signup and voting work in both modes. A public ballot command can only reference public feedback. A space grant confers no ballot authority and revoking the grant does not cancel a registration. Selecting a demo identity simulates the chosen user's rights. Anyone can pick Demo User in a demo, so use synthetic content for restricted examples.

## Who can do what

- A workspace operator creates spaces and manages every supported space policy. An operator sees the space name and grants in this panel. Reading a restricted space through the ordinary FHIR API still requires a matching grant.
- A manager reads a restricted space and edits that space's policy, including appointing managers. Keep at least one active manager. A reader has no power to change grants.
- A user can qualify through any matching grant. Add a named person, anyone signed in, verified HL7 members, co-chairs of one work group or all current co-chairs, or an active trusted practitioner Group. Group membership is direct. The resolver checks validity periods when reading. Role grants depend on trusted rosters and can match nobody if a roster is absent.
- The existing public **Members & terms** dialog manages meeting and issue responsibilities. It requires issue administrator authority for edits. Public roster edits cannot certify private read eligibility.

The trusted bootstrap source for operators is an active, actual practitioner `Group/stoke-space-admins` under the database's reserved `authority` scope. The [server adapter](../src/engine/proxy.ts) also recognizes an existing active `Practitioner/u-you` only in explicit demo mode. All administrators need a live public Practitioner. The HTTP route rejects anonymous requests, cross-site browser calls and agent credentials. It never accepts an administrator declaration in a request body. The adapter currently requires the isolated loopback demo configuration. The [split database roles](../src/engine/roles/README.md) deliberately exclude authority writes from ordinary workflow and read credentials. A production deployment still needs a dedicated trusted administrative writer and verified identities.

## Storage and concurrency

The [administration command](../src/engine/access/admin.ts) builds the resources on the server. A public space gets a Group in the public scope. A restricted space gets a Group in a fresh scope and a [read policy Basic](../src/engine/access/policy.ts) whose subject is that Group. The Basic lives in the authority scope. The command writes revisions, indexes, outbox entries and private Provenance together in a serializable transaction. Provenance targets the specific public Group revision or private policy revision. The private policy identifies the restricted root. Committed changes use the engine's access refresh channel. A reader's next authorized query checks current policy facts even if a browser misses an event.

- `GET /api/admin/spaces?capability` returns whether the panel is available. `GET /api/admin/spaces` lists manageable policies and eligible group names. It omits duplicate, unsupported and malformed policies. Only operators receive member lists for groups created through this interface. Trusted external rosters stay private.
- `POST /api/admin/spaces` takes a name, unique key, visibility and, for a restricted space, a [policy](../src/spaceAdmin.ts). The server reserves a key and generates the identifiers. A conflicting key returns 409.
- `PUT /api/admin/spaces` takes the root ID and replacement policy with `If-Match: W/"<policy version>"`. For visibility changes supply the current policy version on a restricted space or root version on a public space. Missing preconditions return 428. A stale editor sees 412 and can reload the latest settings. A former manager loses authority even with a current version.

- `POST /api/admin/spaces?group` creates a managed group. `PUT` on the same path requires its ID and the reviewed version in If-Match.

## Disposable verification

Run these from the repository root with Docker, Bun, Node and Chromium available.

```sh
bash scripts/engine-check.sh --focus src/engine/access/admin.test.ts src/engine/access/index.test.ts
bash scripts/engine-check.sh --workspace --admin
bash scripts/engine-check.sh --workspace --admin --mixed --ballots
```

The [PostgreSQL tests](../src/engine/access/admin.test.ts) exercise grants, revocation, rollback, simultaneous claims to a key and stale versions. The [browser checks](../scripts/engine-space-admin.cjs) create a space, check unauthorized requests, switch accounts and verify scoped visibility. In mixed mode a second edit forces a stale mobile dialog before revocation.
