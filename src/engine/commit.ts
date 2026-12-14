import type { SQL, TransactionSQL } from "bun";
import { randomUUID, createHash } from "node:crypto";
import { extract } from "./metadata";
import { parseResource, serializeResource, validateResource } from "./wire";
import { SearchError } from "./query";

export async function append(tx: TransactionSQL, r: any, version: number) {
  const key = r.resourceType + "/" + r.id;
  const body = serializeResource({
    ...r,
    meta: { ...r.meta, versionId: String(version) },
  });
  const resource = parseResource(body);
  validateResource(resource);
  await tx`insert into revision(key,version,body) values (${key},${version},${body})`;
  await tx`delete from term where key=${key}`;
  const rows = extract(resource).map(({ code, value, system }, ordinal) => ({
    key,
    ordinal,
    code,
    value,
    system: system ?? null,
  }));
  if (rows.length) await tx`insert into term ${tx(rows)}`;
}
type Decision = { actor: string; device?: string; key: string; bundle: any };
function hash(parts: unknown[]) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}
// Internal persistence boundary. Only accept change sets already authorized and
// constructed by the workflow handler. Never mount as an HTTP transaction route.
export async function commitDecision(db: SQL, scope: string, input: Decision) {
  const { actor, device, key } = input;
  const operation = hash(["decision", scope, actor, device, key]);
  const raw = serializeResource(input.bundle);
  const digest = hash([raw]);
  const bundle = parseResource(raw);
  const [update, answer, proof] = bundle.entry ?? [];
  if (
    bundle.type !== "transaction" ||
    bundle.resourceType !== "Bundle" ||
    bundle.entry?.length !== 3 ||
    update?.request?.method !== "PUT" ||
    update.resource?.resourceType !== "Task" ||
    !/^Task\/[A-Za-z0-9.-]{1,64}$/.test(update.request.url) ||
    update.request.url !== "Task/" + update.resource.id ||
    ![answer, proof].every(
      (e, i) =>
        e?.request?.method === "POST" &&
        e.request.url === ["QuestionnaireResponse", "Provenance"][i] &&
        e.resource?.resourceType === e.request.url &&
        /^urn:uuid:[\da-f-]+$/i.test(e.fullUrl)
    ) ||
    answer.fullUrl === proof.fullUrl
  )
    throw new SearchError("Expected one versioned decision");
  const target = update.request.url;
  return db.begin(async (tx) => {
    const [row] =
      await tx`select current_version from resource where key=${target} and scope=${scope} and not deleted for update`;
    if (!row) throw new SearchError("Unknown task", 404);
    const [previous] =
      await tx`select digest,response from receipt where operation=${operation}`;
    if (previous) {
      if (previous.digest !== digest)
        throw new SearchError("Request key already used", 409);
      return parseResource(previous.response);
    }
    if (update.request.ifMatch !== `W/"${row.current_version}"`)
      throw new SearchError("Stale Task", 412);
    const versions = [row.current_version + 1, 1, 1];
    const ids = [
      target,
      ...[answer, proof].map(
        (e) => e.resource.resourceType + "/" + randomUUID()
      ),
    ];
    const locations = ids.map((id, i) => id + "/_history/" + versions[i]);
    const replacements = new Map([
      [answer.fullUrl, locations[1]],
      [proof.fullUrl, locations[2]],
    ]);
    function rewrite(value: any) {
      if (!value || typeof value !== "object") return;
      if (
        typeof value.reference === "string" &&
        value.reference.startsWith("urn:uuid:")
      ) {
        const actual = replacements.get(value.reference);
        if (!actual) throw new SearchError("Unresolved transaction reference");
        value.reference = actual;
      }
      for (const child of Object.values(value)) rewrite(child);
    }
    rewrite(bundle.entry);
    for (const ref of proof.resource.target ?? [])
      if (ref.reference === target) ref.reference = locations[0];
    if (
      answer.resource.subject?.reference !== target ||
      !locations
        .slice(0, 2)
        .every((loc) =>
          proof.resource.target?.some((ref: any) => ref.reference === loc)
        )
    )
      throw new SearchError("Inconsistent decision graph");
    const [clock] = await tx`select clock_timestamp() as now`;
    const instant = clock.now.toISOString();
    const entry = [];
    for (const [i, item] of bundle.entry.entries()) {
      const resource = item.resource;
      resource.id = ids[i].split("/")[1];
      resource.meta = { ...resource.meta, lastUpdated: instant };
      if (i === 0)
        await tx`update resource set current_version=${versions[i]} where key=${target}`;
      else
        await tx`insert into resource(key,kind,scope,current_version) values (${ids[i]},${resource.resourceType},${scope},1)`;
      await append(tx, resource, versions[i]);
      await tx`insert into outbox(key,version) values (${ids[i]},${versions[i]})`;
      entry.push({
        response: {
          status: i ? "201 Created" : "200 OK",
          location: locations[i],
          etag: `W/"${versions[i]}"`,
          lastModified: instant,
        },
      });
    }
    const response = {
      resourceType: "Bundle",
      type: "transaction-response",
      entry,
    };
    await tx`insert into receipt(operation,digest,response) values (${operation},${digest},${serializeResource(
      response
    )})`;
    return response;
  });
}
