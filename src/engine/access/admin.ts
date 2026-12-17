import { unitRoster } from "../../community/unitHome";
import { membershipRoster } from "../../community/membership";
import { stewardRoster } from "../../community/account";
import type { SQL, TransactionSQL } from "bun";
import { rosterSystem } from "../../wiki/membership";
import { SYS_SPACE_KEY, groupToSpace, spaceToGroup } from "../../model";
import type { ManagedSpace, SpaceAccess, SpaceAdministration } from "../../spaceAdmin";
import { readLimited } from "../../binary/server";
import { executeCommand } from "../commit";
import { stage } from "./stage";
import { localBasePrefix } from "../search/traversal";
import { SearchError } from "../query";
import { parseRevision } from "../wire";
import {
  adminRoster,
  authorityScope,
  membershipGroup,
  directMember,
  policyExtension as ext,
  policyOf,
  policyResource,
} from "./policy";

export {adminRoster};
const idPattern = /^[A-Za-z0-9.-]{1,64}$/;
const unavailable = () => new SearchError("Space administration is unavailable for this account.", 403);
const invalid = () => new SearchError("Choose a valid access policy with at least one manager.", 422);

function grants(body: any): SpaceAccess {
  const result: SpaceAccess = {
    managers: [],
    people: [],
    groups: [],
    signedIn: false,
    members: false,
    chairs: [],
  };
  for (const entry of body.extension) {
    const ref = entry.valueReference?.reference;
    if (entry.url === ext("manager") && ref?.startsWith("Practitioner/")) result.managers.push(ref.slice(13));
    else if (entry.url === ext("person") && ref?.startsWith("Practitioner/"))
      result.people.push(ref.slice(13));
    else if (entry.url === ext("group") && ref?.startsWith("Group/")) result.groups.push(ref.slice(6));
    else if (entry.url === ext("signed-in") && entry.valueBoolean === true) result.signedIn = true;
    else if (entry.url === ext("member") && entry.valueBoolean === true) result.members = true;
    else if (entry.url === ext("cochair") && entry.valueString) result.chairs.push(entry.valueString);
    else if (entry.url !== ext("scope")) throw invalid();
  }
  return result;
}

function checkShape(data: any): asserts data is SpaceAccess {
  if (
    !data ||
    typeof data.signedIn !== "boolean" ||
    typeof data.members !== "boolean" ||
    Object.keys(data).some(
      (k) => !["managers", "people", "groups", "signedIn", "members", "chairs"].includes(k)
    )
  )
    throw invalid();
  for (const key of ["managers", "people", "groups", "chairs"]) {
    const arr = data[key];
    if (
      !Array.isArray(arr) ||
      arr.length > 250 ||
      new Set(arr).size !== arr.length ||
      !arr.every((v) => typeof v === "string" && (idPattern.test(v) || (key === "chairs" && v === "*")))
    )
      throw invalid();
  }
  if (!data.managers.length || data.people.some((id: string) => data.managers.includes(id))) throw invalid();
}

// Read current heads and all competing policies in one snapshot. Never
// distribute raw grants, group members or scope names to untrusted clients.
export async function operator(tx: TransactionSQL, who: string) {
  const actor = "Practitioner/" + who;
  const [account] =
    await tx`select v.body from resource r join revision v on v.key=r.key and v.version=r.current_version
    where r.key=${actor} and not r.deleted and r.scope='public'`;
  if (!account || parseRevision(account.body).active === false) throw unavailable();
  const [operators] =
    await tx`select v.body,transaction_timestamp() as stamp from resource r join revision v on v.key=r.key and v.version=r.current_version
    where r.key=${adminRoster} and not r.deleted and r.scope='authority'`;
  return Boolean(operators && directMember(parseRevision(operators.body), actor, new Date(operators.stamp).toISOString()));
}

async function context(tx: TransactionSQL, who: string, mixed: boolean, canCreate: boolean) {
  const policies = new Map<string, ReturnType<typeof policyOf>>();
  if (mixed) {
    // A delegated manager can only appear by explicit Practitioner reference.
    // The shared resolver function also returns conflicting policies for each scope.
    const rows = !canCreate
      ? await tx`select * from public.read_policy_candidates(array[${"Practitioner/" + who}::text])`
      : await tx`select r.key,v.body,v.version from authority_policy p join resource r on p.key=r.key and p.version=r.current_version
       join revision v on r.key=v.key and r.current_version=v.version where r.scope='authority' and not r.deleted and cardinality(p.scopes)>0`;
    for (const row of rows) {
      const candidate = policyOf({ key: row.key, version: row.version, body: parseRevision(row.body) });
      if (candidate) policies.set(candidate.scope, policies.has(candidate.scope) ? undefined : candidate);
    }
  }
  if (!canCreate && !policies.size) throw unavailable();
  const roots = await tx`select r.key,r.scope,t.value,v.body,r.current_version as version
    from resource r join revision v on r.key=v.key and r.current_version=v.version join term t on t.key=r.key
    where r.kind='Group' and r.scope<>'authority' and not r.deleted and t.code='identifier' and t.system=${SYS_SPACE_KEY}`;
  const spaces: ManagedSpace[] = [];
  for (const root of roots) {
    const space = groupToSpace(parseRevision(root.body));
    root.name = space.name;
    const item: ManagedSpace = {
      id: root.key.slice(6),
      key: root.value,
      name: space.name,
      version: root.version,
    };
    if (
      mixed &&
      canCreate &&
      (space.trackers.length || space.source || !/^space-[a-f0-9-]{36}$/.test(item.id))
    ) {
      item.visibilityLock =
        "This space predates access management or has linked content. Moving it requires a migration of its content and history.";
    }
    if (root.scope === "public") {
      if (canCreate) spaces.push(item);
      continue;
    }
    const policy = policies.get(root.scope);
    if (!policy || policy.root !== root.key || policy.fact.body.modifierExtension) continue;
    try {
      const audience = grants(policy.fact.body);
      checkShape(audience);
      if (canCreate || audience.managers.includes(who))
        spaces.push({ ...item, policy: { ...audience, version: policy.fact.version } });
    } catch {
      /* Do not rewrite unrecognized or malformed policies. */
    }
  }
  if (!canCreate && !spaces.length) throw unavailable();
  const groups = mixed
    ? await tx`select r.key,v.version,v.body,v.body::jsonb->>'name' as name from resource r join revision v on r.key=v.key and v.version=r.current_version
     where r.kind='Group' and r.scope='authority' and not r.deleted and v.body::jsonb @> '{"active":true,"actual":true,"type":"practitioner"}'::jsonb
     and not (v.body::jsonb ? 'modifierExtension') and r.key not in (${adminRoster},${membershipGroup},${stewardRoster},${unitRoster},${membershipRoster})
     and not exists(select from jsonb_array_elements(v.body::jsonb->'identifier') i where i->>'system'=${rosterSystem})
     order by name,r.key`
    : [];
  const chairUnits = roots
    .filter((r: any) => mixed && (r.scope === "public" || spaces.some((s) => s.id === r.key.slice(6))))
    .map((r: any) => ({ id: r.key.slice(6), name: r.name || r.value }))
    .sort((a: any, b: any) => a.name.localeCompare(b.name));
  const listing: SpaceAdministration = {
    canCreate,
    restricted: mixed,
    spaces: spaces.sort((a, b) => a.name.localeCompare(b.name)),
    chairUnits,
    groups: groups.map((g: any) => {
      const id = g.key.slice(6);
      const name = g.name || id;
      const body = parseRevision(g.body);
      if (canCreate && isManagedGroup(body))
        return {
          id,
          name,
          version: g.version,
          members: (body.member ?? []).map((m: any) => m.entity.reference.slice(13)),
        };
      return { id, name };
    }),
  };
  return { listing, roots, policies };
}

// Roster groups, imported groups and operator assignments have their own
// sources of authority. Only groups created by this command are editable.
const managedGroupTag = "https://stoke.exe.xyz/fhir/CodeSystem/space-access-group";
function isManagedGroup(body: any) {
  return (
    /^readers-[a-f0-9-]{36}$/.test(body.id) &&
    body.meta?.tag?.some((t: any) => t.system === managedGroupTag && t.code === "managed") &&
    !body.identifier &&
    !body.modifierExtension &&
    (body.member ?? []).every(
      (m: any) =>
        /^Practitioner\/[A-Za-z0-9.-]{1,64}$/.test(m.entity?.reference) &&
        !m.period &&
        !m.inactive &&
        !m.modifierExtension
    )
  );
}
async function checkPeople(tx: TransactionSQL, ids: string[]) {
  if (!ids.length) return;
  const keys = ids.map((id) => "Practitioner/" + id);
  const valid =
    await tx`select r.key from resource r join revision v on r.key=v.key and v.version=r.current_version
    where r.key in ${tx(
      keys
    )} and r.scope='public' and not r.deleted and v.body::jsonb->>'active' is distinct from 'false'`;
  if (valid.length !== ids.length) throw new SearchError("Choose active workspace members.", 422);
}
function reviewed(req: Request, version: number) {
  if (!req.headers.has("if-match")) throw new SearchError("A reviewed version is required.", 428);
  if (req.headers.get("if-match") !== `W/"${version}"`)
    throw new SearchError("Access settings changed. Reload before saving.", 412);
}
async function saveGroup(tx: TransactionSQL, req: Request, listing: SpaceAdministration, data: any) {
  if (!listing.restricted || !listing.canCreate) throw unavailable();
  const creating = req.method === "POST";
  const item = listing.groups.find((group) => group.id === data.id);
  if (!creating) {
    if (!item?.version) throw unavailable();
    reviewed(req, item.version);
  }
  const name = typeof data.name === "string" ? data.name.trim() : "";
  if (
    !name ||
    name.length > 120 ||
    !Array.isArray(data.members) ||
    data.members.length > 500 ||
    new Set(data.members).size !== data.members.length ||
    !data.members.every((id: unknown) => typeof id === "string" && idPattern.test(id))
  )
    throw new SearchError("Choose a group name and up to 500 distinct members.", 422);
  if (listing.groups.some((g) => g.id !== item?.id && g.name.toLowerCase() === name.toLowerCase()))
    throw new SearchError("That group name is already in use.", 409);
  await checkPeople(tx, data.members);
  const id = item?.id ?? "readers-" + crypto.randomUUID();
  const target = await stage(
    tx,
    {
      resourceType: "Group",
      id,
      name,
      active: true,
      actual: true,
      type: "practitioner",
      meta: { tag: [{ system: managedGroupTag, code: "managed" }] },
      ...(data.members.length && {
        member: data.members.map((user: string) => ({ entity: { reference: "Practitioner/" + user } })),
      }),
    },
    authorityScope,
    item?.version
  );
  return { id, target };
}

function evidence(actor: string, target: string, activity: string) {
  return {
    resourceType: "Bundle",
    type: "transaction",
    entry: [
      {
        request: { method: "POST", url: "Provenance" },
        resource: {
          resourceType: "Provenance",
          recorded: new Date().toISOString(),
          target: [{ reference: target }],
          activity: { text: activity },
          agent: [{ who: { reference: actor } }],
        },
      },
    ],
  };
}

// A visibility transition must cover all versions and all index slots.
// A populated space needs an ownership plan for the related resources.
// Never move its Group alone or accidentally publish another scope.
async function moveRoot(
  tx: TransactionSQL,
  root: { key: string; body: string; scope: string; version: number },
  scope: string,
  base?: string
) {
  const key = root.key;
  const prefix = localBasePrefix(base);
  const prefixes = prefix ? ["", prefix] : [""];
  const [occupied] = await tx`
    select exists(select from resource where scope <> 'public' and scope in (${scope},${root.scope}) and key<>${key})
      or exists(
        -- The root and all its versions change audience. Probe the incoming
        -- reference index for each address, including links in old revisions.
        select from (
          select ${key}::text as ref
          union all
          select key || '/_history/' || version from revision where key=${key}
        ) targets cross join jsonb_array_elements_text(${JSON.stringify(prefixes)}::text::jsonb) hosts(prefix)
        cross join lateral (
          select 1 from revision where scope <> 'authority' and
            jsonb_path_query_array(body::jsonb,'lax $.**.reference','{}',true) @> jsonb_build_array(hosts.prefix || targets.ref)
          offset 0
        ) incoming
      )
      as linked`;
  if (occupied.linked)
    throw new SearchError(
      "This space has linked content. Its content and history need to move together.",
      409
    );
  const body = parseRevision(root.body);
  if (body.meta) delete body.meta.lastUpdated;
  await tx`set constraints revision_key_scope_fkey,term_key_scope_fkey deferred`;
  const [row] = await tx`update resource set scope=${scope} where key=${key} and scope=${root.scope}
    and current_version=${root.version} and not deleted returning key`;
  if (!row) throw new SearchError("Space changed. Reload before saving.", 412);
  await tx`update revision set scope=${scope} where key=${key}`;
  await tx`update indexed_term set scope=${scope} where key=${key}`;
  await tx`set constraints revision_key_scope_fkey,term_key_scope_fkey immediate`;
  return stage(tx, body, scope, root.version);
}

export function spaceAdministration(db: SQL, mixed: boolean, base?: string) {
  return async (req: Request, who: string) => {
    const headers = { "cache-control": "private, no-store" };
    const respond = (data: unknown, status = 200) => Response.json(data, { status, headers });
    try {
      if (req.method === "GET") {
        const probe = new URL(req.url).searchParams.has("capability");
        try {
          const data = await db.begin("isolation level repeatable read read only", async (tx) => {
            const canCreate = await operator(tx, who);
            if (probe && canCreate) return { allowed: true, trackerRules: mixed };
            return (await context(tx, who, mixed, canCreate)).listing;
          });
          return respond(probe && !('allowed' in data) ? { allowed: true } : data);
        } catch (error) {
          if (probe && error instanceof SearchError && error.status === 403)
            return respond({ allowed: false });
          throw error;
        }
      }
      const creating = req.method === "POST";
      if (!creating && req.method !== "PUT") throw new SearchError("Unsupported operation.", 405);
      if (!/^application\/(fhir\+)?json\b/i.test(req.headers.get("content-type") || ""))
        throw new SearchError("Send JSON.", 415);
      const raw = await readLimited(req, 64000);
      if ("refused" in raw) throw new SearchError("The policy is too large.", 413);
      let input: any;
      try {
        input = JSON.parse(raw.text);
      } catch {
        throw invalid();
      }
      const group = new URL(req.url).searchParams.has("group");
      const allowed = group
        ? creating
          ? ["name", "members"]
          : ["id", "name", "members"]
        : creating
        ? ["key", "name", "visibility", "policy"]
        : ["id", "visibility", "policy"];
      if (
        !input ||
        typeof input !== "object" ||
        Array.isArray(input) ||
        Object.keys(input).some((k) => !allowed.includes(k))
      )
        throw invalid();
      const actor = "Practitioner/" + who;
      let result: { id: string } | undefined;
      await executeCommand(
        db,
        { actor, scope: authorityScope },
        "space-admin",
        raw.text,
        async (tx) => async () => {
          const { listing, roots, policies } = await context(tx, who, mixed, await operator(tx, who));
          if (group) {
            const saved = await saveGroup(tx, req, listing, input);
            result = { id: saved.id };
            return evidence(actor, saved.target, creating ? "Reader group created" : "Reader group updated");
          }
          let scope: string,
            root: string,
            policyId: string,
            version = 0;
          // Authority Provenance may target a public Group or its own policy.
          // The private Group is linked through the policy subject.
          let target: string;
          if (creating) {
            if (!listing.canCreate) throw unavailable();
            if (
              typeof input.key !== "string" ||
              !/^[A-Z][A-Z0-9-]{1,23}$/.test(input.key) ||
              typeof input.name !== "string" ||
              !input.name.trim() ||
              input.name.length > 120
            )
              throw new SearchError(
                "Use a space name and a unique key of 2–24 uppercase letters, digits or hyphens.",
                422
              );
            if (input.visibility !== "public" && input.visibility !== "restricted") throw invalid();
            if (input.visibility === "restricted" && !mixed)
              throw new SearchError("Restricted spaces require scoped reads.", 409);
            if (input.visibility === "public" && input.policy !== undefined) throw invalid();
            if (roots.some((r: any) => r.value.toUpperCase() === input.key))
              throw new SearchError("This space key is already in use.", 409);
            const id = "space-" + crypto.randomUUID();
            root = "Group/" + id;
            policyId = "policy-" + id;
            scope = input.visibility === "public" ? "public" : id;
            const space = spaceToGroup({
              id,
              key: input.key,
              name: input.name.trim(),
              members: [],
              trackers: [],
              description: "",
              color: "#0C66E4",
            });
            delete space.member;
            target = await stage(tx, space, scope);
          } else {
            const space = listing.spaces.find((s) => s.id === input.id);
            if (!space || (!space.policy && input.visibility !== "restricted")) throw unavailable();
            root = "Group/" + space.id;
            const current = roots.find((r: any) => r.key === root);
            scope = current.scope;
            reviewed(req, space.policy?.version ?? space.version);
            if (input.visibility !== undefined) {
              if (!mixed || !listing.canCreate) throw unavailable();
              if (space.visibilityLock) throw new SearchError(space.visibilityLock, 409);
              if (scope === "public" && input.visibility === "restricted") {
                scope = "space-" + crypto.randomUUID();
                policyId = "policy-" + space.id;
                const [prior] = await tx`select v.version,v.body from resource r join revision v
                   on r.key=v.key and r.current_version=v.version
                   where r.key=${"Basic/" + policyId} and r.scope='authority' and not r.deleted`;
                if (prior) {
                  const inactive = parseRevision(prior.body);
                  if (inactive.code?.text !== "Retired space policy" || inactive.subject?.reference !== root)
                    throw invalid();
                  version = prior.version;
                }
                await moveRoot(tx, current, scope, base);
              } else if (scope !== "public" && input.visibility === "public" && !input.policy) {
                const p = policies.get(scope)!;
                policyId = p.fact.body.id;
                if (policyId !== "policy-" + space.id) throw invalid();
                await moveRoot(tx, current, "public", base);
                target = await stage(
                  tx,
                  {
                    resourceType: "Basic",
                    id: policyId,
                    code: { text: "Retired space policy" },
                    subject: { reference: root },
                  },
                  authorityScope,
                  p.fact.version
                );
                scope = "public";
              } else throw invalid();
            } else {
              const p = policies.get(scope)!;
              policyId = p.fact.body.id;
              version = p.fact.version;
            }
          }
          if (scope !== "public") {
            const access = input.policy;
            checkShape(access);
            await checkPeople(tx, [...access.managers, ...access.people]);
            if (
              access.groups.some((id) => !listing.groups.some((g) => g.id === id)) ||
              access.chairs.some((id) => id !== "*" && !listing.chairUnits.some((s) => s.id === id))
            )
              throw invalid();
            const policy = policyResource({
              id: policyId,
              root,
              scope,
              managers: access.managers.map((id) => "Practitioner/" + id),
              readers: [
                ...access.people.map((id) => ({ kind: "person" as const, reference: "Practitioner/" + id })),
                ...access.groups.map((id) => ({ kind: "group" as const, reference: "Group/" + id })),
                ...access.chairs.map((id) => ({ kind: "cochair" as const, unit: id })),
                ...(access.members ? [{ kind: "member" as const }] : []),
                ...(access.signedIn ? [{ kind: "signed-in" as const }] : []),
              ],
            });
            target = await stage(tx, policy, authorityScope, version);
          }
          result = { id: root.slice(6) };
          return evidence(actor, target!, creating ? "Space created" : "Read policy updated");
        }
      );
      return respond(result, creating ? 201 : 200);
    } catch (error) {
      if (error instanceof SearchError) return respond({ error: error.message }, error.status);
      console.error("Space administration failed", error instanceof Error ? error.name : "unknown");
      return respond({ error: "Space settings could not be saved or loaded." }, 500);
    }
  };
}
