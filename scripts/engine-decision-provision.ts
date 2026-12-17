// Offline owner operation for a disposable native workspace. The maintainer
// supplies a reviewed operator and FHIR transaction, never an HTTP caller.
import { SQL, type TransactionSQL } from "bun";
import { isDeepStrictEqual as same } from "node:util";
import { checkAppointmentReplacement, checkTrackerPolicyReplacement } from "../src/community/authority";
import { executeCommand } from "../src/engine/commit";
import { authorityScope } from "../src/engine/access/policy";
import { stage } from "../src/engine/access/stage";
import { parseResource, validateResource } from "../src/engine/wire";

export function parseDecisions(raw: string): { resource: any; version: number }[] {
  const bundle = parseResource(raw);
  validateResource(bundle);
  if (bundle.resourceType !== "Bundle" || bundle.type !== "transaction" || !bundle.entry?.length ||
      !same(bundle, { resourceType: "Bundle", type: "transaction", entry: bundle.entry }))
    throw Error("Expected a tracker policy transaction");
  const seen = new Set<string>();
  return bundle.entry.map(({ request, resource }: any, i: number) => {
    const url = resource?.resourceType + "/" + resource?.id;
    const version = request?.ifNoneMatch === "*" ? 0 :
      Number(/^W\/"([1-9][0-9]*)"$/.exec(request?.ifMatch)?.[1]);
    const condition = version ? { ifMatch: 'W/"' + version + '"' } : { ifNoneMatch: "*" };
    if (!Number.isSafeInteger(version) || seen.has(url) ||
        !same(bundle.entry[i], { resource, request: { method: "PUT", url, ...condition } }))
      throw Error("Expected one conditional PUT per tracker policy or appointment");
    seen.add(url);
    return { resource, version };
  });
}

export async function stageDecisions(tx: TransactionSQL, actor: string, changes: ReturnType<typeof parseDecisions>) {
  // Serialize conflicting edits and provision all entries or none.
  await tx`select generation from decision_guard for update`;
  const target = [];
  for (const { resource, version } of changes) {
    if (resource.resourceType === "PractitionerRole")
      await checkAppointmentReplacement(tx, actor, resource, version);
    else await checkTrackerPolicyReplacement(tx, actor, resource, version);
    target.push({ reference: await stage(tx, resource, authorityScope, version) });
  }
  return target;
}

export function provisionDecisions(db: SQL, actor: string, raw: string, preview = true) {
  const changes = parseDecisions(raw);
  return executeCommand(db, { scope: authorityScope, actor, preview }, "tracker-policies", raw,
    async tx => async () => {
      const target = await stageDecisions(tx, actor, changes);
      return {
        resourceType: "Bundle", type: "transaction", entry: [{
          request: { method: "POST", url: "Provenance" },
          resource: {
            resourceType: "Provenance", recorded: new Date().toISOString(), target,
            activity: { text: "Tracker policies provisioned" }, agent: [{ who: { reference: actor } }],
          },
        }],
      };
    });
}

if (import.meta.main) {
  let db: SQL | undefined;
  try {
    const url = new URL(process.env.STOKE_ENGINE_REHEARSAL!);
    const [actor, flag, ...rest] = process.argv.slice(2);
    if (url.hostname !== "127.0.0.1" || !/^\/journey_[a-f0-9]{32}$/.test(url.pathname) ||
        !["postgres:", "postgresql:"].includes(url.protocol) || url.search || url.hash ||
        !actor || (flag !== undefined && flag !== "--apply") || rest.length)
      throw Error("Expected a disposable workspace, operator and optional --apply");
    db = new SQL(url.href, { max: 1 });
    await provisionDecisions(db, actor, await Bun.stdin.text(), flag !== "--apply");
    console.log(flag ? "Applied tracker policies." : "Validated tracker policies. No changes saved.");
  } catch {
    console.error("Check the isolated workspace, operator, tracker, policy versions, appointments and eligible groups or named participants.");
    process.exitCode = 1;
  } finally {
    await db?.close();
  }
}
