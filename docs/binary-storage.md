# Attachments and HAPI storage

The starter image in deploy/docker-compose.yml pins v9.0.0-1 by digest. It serves FHIR R4. Local workspace and rehearsal runs add deploy/binary-disk.yml. Use the same overlay on the public demo. This enables HAPI's BinaryStorageInterceptor and its filesystem provider. The init container sets owner 65532 on a separate private volume mounted at /objects. The threshold is one byte. This is a server-wide interceptor and can affect eligible attachment data outside Binary resources.

Clients still read /fhir/Binary/{id}. The proxy checks uploads and serves inert downloads. Page and issue files use DocumentReference.context.related and content.attachment.url. Inline images use Binary URLs directly. HAPI can find documents through a page with `DocumentReference?related:Composition.title=BinaryLabMinutes`. The chain follows the related reference. The file URL itself is a URL, so it does not provide a FHIR reference chain into Binary.

Choose **Insert → Attachment** in a saved page to upload a file or link an existing one. The upload joins the page’s file list immediately. Only the link in the text waits for publication. Discarding a draft leaves uploaded files attached. The uploader can remove a file from the reader’s file list.

## Transaction responses

The proxy commits each Binary and its Provenance together. HAPI defers writing new bytes to its precommit hook. Asking for a representation inside that transaction can trigger HAPI-1330 when the response tries to read the object too early. The proxy requests a minimal response for Binary creation and returns the assigned ID and version from the transaction location with the validated content type and security context. Read the Binary after commit to retrieve bytes.

Attachment lists update when a DocumentReference appears or disappears. The subscription uses its related Task or Composition. Uploading an unlinked Binary alone leaves the list unchanged. The [weekly editor rehearsal](editor-recovery.md#rehearse-a-full-working-group-week) checks this path through the proxy.

## Operations

- Keep the same Compose project and include the storage overlay on every subsequent start. Back up pgdata and binary-data together with writes stopped. Restore them together. Preserve the matching Lucene volume or rebuild the index. An earlier PostgreSQL-only backup cannot restore new external objects.
- Existing inline data remains readable. Enabling the interceptor does not rewrite historical versions or move existing files. Switching backends requires copying and validating the objects with their keys and metadata intact.
- Continue to enforce Stoke's 5 MB limit. Reads through the proxy still buffer and decode FHIR JSON. External storage does not add range requests, streaming or additional upload capacity.
- The proxy's sweeper examines current resources. Review retention before depending on old versions to keep otherwise unused files alive.

## Isolated storage tests

Run `scripts/binary-lab.sh disk` and `scripts/binary-lab.sh rustfs` with Docker Compose, Bun, jq, curl and OpenSSL. Each uses a separate loopback HAPI server (18271 or 18273). RustFS binds 18272. Add `stop` to either command to stop that lab without discarding its volumes. The RustFS lab keeps local credentials and build files under ~/hobby/.agent-scratch/stoke-binary-lab.

After a successful disk test, run `scripts/binary-lab.sh disk restore`. This stops the lab and copies its cold PostgreSQL, binary and Lucene volumes into a fresh Compose project. It verifies the same bytes and searches against that independent server, then removes the copy. The original fixture stays stopped. This tests recovery on the same host with the same images. It does not verify an off-host backup or an upgrade.

The tests create a Binary and Provenance together in a FHIR transaction and compare raw bytes, FHIR JSON, version reads and positive and negative searches before and after restart, then check the storage backend. The RustFS experiment loads an IBinaryStorageSvc implementation through Spring. It signs requests with the starter's bundled AWS SDK and confines requests to the private lab endpoint and bucket. It buffers objects and assumes HAPI's default unprefixed object IDs. This is a test adapter. It has no remote deployment configuration. Before broader use, test partial writes, object loss and expunge, add recovery and monitoring, and use managed credentials and TLS.
