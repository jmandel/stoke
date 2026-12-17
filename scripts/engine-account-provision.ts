// Initial, offline installation for a disposable workspace. Trust only the
// operator's explicit inputs. Never infer a person match or a login from email.
import { SQL } from "bun";
import { identityDefinitions } from "../src/community/identityReview";
import { employmentRole, contactScope, reviewScope, identityStewards, type Employment } from "../src/community/account";
import { authorityScope } from "../src/engine/access";
import { publicPractitioner } from "../src/engine/account";
import { append } from "../src/engine/commit";
import { parseResource } from "../src/engine/wire";
import { requireGeneration } from "../src/engine/generations";
import { identityBindings } from "../src/engine/service/contact";

type Installation = { stewards: string[]; employments: Employment[]; identityReview?: boolean };
export async function provisionWorkContacts(db: SQL, plan: Installation, config?: string) {
  const bindings = identityBindings(config);
  if (!bindings || !Array.isArray(plan?.stewards) || !plan.stewards.length ||
      !Array.isArray(plan.employments) || (!plan.employments.length && !plan.identityReview) ||
      (plan.identityReview !== undefined && typeof plan.identityReview !== "boolean") ||
      Object.keys(plan).some(k => !["stewards", "employments", "identityReview"].includes(k)))
    throw Error("Supply steward IDs, protected services and separate identity bindings");
  const stewards = plan.stewards.map(id => {
    const key = "Practitioner/" + id;
    if (typeof id !== "string" || !bindings.has(key)) throw Error("A steward lacks an identity binding");
    return key;
  });
  if (new Set(stewards).size !== stewards.length) throw Error("Duplicate steward");
  const records = plan.employments.map(employmentRole);
  if (new Set(records.map(r => r.id)).size !== records.length) throw Error("Duplicate employment ID");
  await db.begin("isolation level serializable", async tx => {
    await tx`lock table write_gate in share row exclusive mode`;
    await requireGeneration(tx, true);
    for (const key of stewards)
      if (!await publicPractitioner(tx, key)) throw Error("A steward is missing or inactive");
    const [{ now }] = await tx`select transaction_timestamp() as now`;
    const day = now.toISOString().slice(0, 10);
    for (const record of records) {
      if (record.active && record.period.start <= day && (!record.period.end || record.period.end >= day) && !record.telecom)
        throw Error("A current employment needs a work email");
      if (!await publicPractitioner(tx, record.practitioner.reference)) throw Error("Unknown or inactive employee");
      const [org] = await tx`select v.body from resource r join revision v on v.key=r.key and v.version=r.current_version
        where r.key=${record.organization.reference} and r.kind='Organization' and r.scope='public' and not r.deleted`;
      const employer = org && parseResource(org.body);
      if (!employer?.name?.trim() || employer.active === false || employer.modifierExtension ||
          employer._active || employer.implicitRules) throw Error("Unknown or inactive employer");
    }
    const initial = [
      { scope: authorityScope, resource: identityStewards(stewards) },
      ...records.map(resource => ({ scope: contactScope, resource })),
      ...(plan.identityReview ? identityDefinitions().map(resource => ({ scope: reviewScope, resource })) : []),
    ];
    for (const { scope, resource } of initial) {
      const key = resource.resourceType + "/" + resource.id;
      await tx`insert into resource(key,kind,scope,current_version) values (${key},${resource.resourceType},${scope},1)`;
      await append(tx, resource, 1, scope);
    }
  });
}

if (import.meta.main) {
  let db: SQL | undefined;
  try {
    const url = new URL(process.env.STOKE_ENGINE_REHEARSAL!);
    if (url.hostname !== "127.0.0.1" || !/^\/journey_[a-f0-9]{32}$/.test(url.pathname) ||
        !["postgres:", "postgresql:"].includes(url.protocol) || url.search || url.hash)
      throw Error("Expected a disposable workspace");
    const plan = JSON.parse(await Bun.stdin.text());
    db = new SQL(url.href, { max: 1 });
    await provisionWorkContacts(db, plan, process.env.STOKE_IDENTITY_BINDINGS);
    console.log("Installed the initial steward roster and requested private records.");
  } catch {
    // Neither invalid input nor database errors should print private records.
    console.error("Provisioning failed. Check the isolated database, bindings, input and existing records.");
    process.exitCode = 1;
  } finally {
    await db?.close();
  }
}
