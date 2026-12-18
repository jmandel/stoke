// This action can only create *both* endpoints. Attaching an existing
// space or transferring a home would require separate authority and versions.
import type { SQL } from "bun";
import { provenanceAgents } from "../../agent/server";
import { unitRoster } from "../../community/unitHome";
import { COMMUNITY, SYS_SPACE_KEY, spaceToGroup } from "../../model";
import { operationCoding } from "../../provenance";
import { authorityScope } from "../access/policy";
import { stage } from "../access/stage";
import { executeCommand } from "../commit";
import { SearchError } from "../query";
import type { RequiredCheck } from "../validation";
import { checkCommunitySpace } from "../validation/community";
import { parseResource, serializeResource, validateResource } from "../wire";
import { isSteward } from "./contact";

const invalid = () => new SearchError("Supply a workgroup or accelerator, name, space key, public audience and reason.", 422);

function parameters(raw: string) {
  let input: any;
  try {
    input = parseResource(raw);
    validateResource(input);
  } catch {
    throw invalid();
  }
  if (input.resourceType !== "Parameters" || Object.keys(input).length !== 2 || input.parameter?.length !== 5)
    throw invalid();
  function field(name: string, type = "valueString"): string {
    const param = input.parameter.find((p: any) => p.name === name);
    const value = param?.[type];
    if (typeof value !== "string" || Object.keys(param).length !== 2 || !value.trim()) throw invalid();
    return value;
  }
  const kind = field("kind", "valueCode");
  const name = field("name").trim();
  const key = field("spaceKey");
  const reason = field("reason").trim();
  if ((kind !== "workgroup" && kind !== "accelerator") || field("audience", "valueCode") !== "public" ||
      name.length > 120 || !/^[A-Z][A-Z0-9-]{1,23}$/.test(key)) throw invalid();
  return { kind, name, key, reason };
}

export async function createWithHome(db: SQL, actor: string, method: "picked" | "github", request: Request, requiredCheck?: RequiredCheck) {
  if (request.method !== "POST") throw new SearchError("Create a unit and home with POST", 405);
  if (new URL(request.url).search || ["if-match", "if-none-match", "if-none-exist"].some(h => request.headers.has(h)))
    throw new SearchError("Unexpected unit creation parameters");
  if (!/^application\/fhir\+json(?:\s*;|$)/i.test(request.headers.get("content-type") ?? ""))
    throw new SearchError("Expected FHIR JSON Parameters", 415);
  const id = request.headers.get("idempotency-key");
  if (!id || id.length > 255) throw new SearchError("Supply a stable Idempotency-Key");
  const raw = await request.text();
  if (Buffer.byteLength(raw) > 16384) throw new SearchError("Request too large", 413);
  const { kind, name, key, reason } = parameters(raw);
  let replay = false;
  const response = await executeCommand(db, { actor, scope: authorityScope, key: id, requiredCheck },
    "create-with-home", raw, async tx => {
      if (!await isSteward(tx, actor, true, unitRoster)) throw new SearchError("Unit stewardship is required", 403);
      return async () => {
        // Same identifier namespace as standalone spaces, across all scopes.
        // A concurrent claimant conflicts with this serializable predicate.
        const [used] = await tx`select 1 from term t join resource r using(key)
          where r.kind='Group' and not r.deleted and t.code='identifier' and t.system=${SYS_SPACE_KEY}
            and t.folded_digest=md5(lower(${key}))::uuid and upper(t.value)=${key} limit 1`;
        if (used) throw new SearchError("This space key is already in use.", 409);
        const unit = {
          resourceType: "Organization", id: crypto.randomUUID(), active: true, name,
          type: [{ coding: [{ system: COMMUNITY.unitKind, code: kind }] }],
        };
        const home = spaceToGroup({
          id: "space-" + crypto.randomUUID(), homeUnit: unit.id, key, name, members: [], trackers: [],
          description: "", color: "#0C66E4",
        });
        delete home.member;
        checkCommunitySpace(home);
        const target = [
          { reference: await stage(tx, unit, "public", 0, requiredCheck) },
          { reference: await stage(tx, home, "public", 0, requiredCheck) },
        ];
        const proof = {
          resourceType: "Provenance", recorded: new Date().toISOString(), target,
          activity: { coding: [operationCoding("CREATE")], text: "Created unit and public home" },
          reason: [{ text: reason }], agent: provenanceAgents(actor.slice(13), method),
        };
        return {
          resourceType: "Bundle", type: "transaction",
          entry: [{ request: { method: "POST", url: "Provenance" }, resource: proof }],
        };
      };
    }, () => { replay = true; });
  const [unit, home] = response.entry[0].resource.target;
  if (replay) {
    // An operator could have restricted the home since the first response.
    const keys = [unit, home].map(target => target.reference.split("/_history/")[0]);
    const available = await db`select key from resource where key in ${db(keys)} and scope='public' and not deleted`;
    if (available.length !== 2) throw new SearchError("Unit or home unavailable", 404);
  }
  return new Response(serializeResource({ resourceType: "Parameters", parameter: [
    { name: "unit", valueReference: unit }, { name: "home", valueReference: home },
  ] }), { headers: { "content-type": "application/fhir+json", "cache-control": "private, no-store" } });
}
