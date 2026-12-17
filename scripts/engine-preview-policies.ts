// Simulation sites only. Translate reviewed, reconciled evidence into a
// separate, create-only authority transaction. Never grant by name or space.
import { SQL } from "bun";
import { isDeepStrictEqual } from "node:util";
import { workspaceAccounts } from "../src/model";
import { executeCommand } from "../src/engine/commit";
import { stage } from "../src/engine/access/stage";
import { authorityScope } from "../src/engine/access/policy";
import { parseDecisions, stageDecisions } from "./engine-decision-provision";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import config from "../deploy/preview-trackers.json";
import sites from "../deploy/ingestion.json";
import { verifiedChair } from "../src/community/authority";
import { feedbackPolicies } from "./engine-preview-feedback";
import { intakePolicy } from "../src/community/intake";
import { prepareUnits, type Review } from "../src/port/communityOrganizations";

const hash = (data: string) => createHash("sha256").update(data).digest("hex");
export function simulationPolicies(units: Review["units"], roles: any[], observed: string) {
  assert(config.version === 1 && new Date(observed).toISOString() === observed);
  // The observation establishes the earliest day of the simulated grant.
  // It does not claim a historical appointment start date.
  const start = observed.slice(0, 10);
  const tracker = (key: string) => "Basic/tracker-" + key.toLowerCase();
  const policies: any[] = config.filing.map(key =>
    intakePolicy(tracker(key), "signed-in", "preview-file-" + key.toLowerCase()));
  const destinations = new Set<string>();
  const routes = config.feedback.map(key => {
    const eligible = units.filter(u => u.routes.some(r => r.tracker === key)).map(u => {
      assert(u.newHome?.organization !== "restricted");
      return "Organization/" + u.id;
    }).sort();
    assert(eligible.length && new Set(eligible).size === eligible.length);
    for (const ref of eligible) destinations.add(ref);
    policies.push(...feedbackPolicies(key, eligible));
    return { key, eligible };
  });

  const seen = new Set<string>();
  const appointments: ReturnType<typeof verifiedChair>[] = [];
  for (const r of roles) {
    if (r.resourceType !== "PractitionerRole" || !destinations.has(r.organization?.reference)) continue;
    const label = r.code?.[0]?.text;
    if (!["Chair", "Co-Chair", "Interim Co-Chair"].includes(label)) continue;
    assert(r.active !== false && r.code.length === 1 && r.meta?.tag?.[0]?.code === "directory-reported");
    const practitioner = r.practitioner.reference, unit = r.organization.reference;
    assert(/^Practitioner\/[a-zA-Z0-9.-]{1,64}$/.test(practitioner));
    const month = r.period?.end;
    if (!month) continue;
    assert(/^\d{4}-(0[1-9]|1[0-2])$/.test(month));
    const end = new Date(Date.UTC(Number(month.slice(0,4)), Number(month.slice(5)), 0)).toISOString().slice(0,10);
    if (end < start) continue;
    const key = practitioner + "|" + unit;
    assert(!seen.has(key), "Review overlapping appointments");
    seen.add(key);
    appointments.push(verifiedChair({ id: "preview-chair-" + hash(key).slice(0,32),
      practitioner, unit, role: label === "Chair" ? "chair" : "cochair", start, end }));
  }
  appointments.sort((a,b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const entry = [...policies, ...appointments].map(resource => ({
    resource, request: { method: "PUT", url: resource.resourceType + "/" + resource.id, ifNoneMatch: "*" },
  }));
  const transaction = JSON.stringify({ resourceType: "Bundle", type: "transaction", entry });
  return { transaction, sha256: hash(transaction), routes, appointments };
}

export function previewPolicies(run: string, pin: string) {
  function read(file: string, expected: string) {
    const raw = readFileSync(file, "utf8");
    assert(hash(raw) === expected, "Unexpected preview input");
    return JSON.parse(raw);
  }
  const manifest = read(join(run, "manifest.json"), pin);
  const source = (name: string) => read(join(run, "../../inputs", name), manifest.inputs[name]);
  const review: Review = source("units/review.json");
  const { organizations } = prepareUnits(source("units/inventory.json"), review);
  const records = join(run, "roles/resources.ndjson");
  const raw = readFileSync(records, "utf8");
  assert(hash(raw) === manifest.rehearsal.roles.resourceHash);
  const roles = raw.trimEnd().split("\n").map(line => JSON.parse(line));
  const people = new Set(source("people.json").map((p: any) => p.id));
  const profiles = readFileSync(join(run, "../../inputs/profile-practitioners.ndjson"), "utf8");
  assert(hash(profiles) === manifest.inputs["profile-practitioners.ndjson"]);
  const participants = new Map<string, any>();
  for (const line of profiles.trimEnd().split("\n")) {
    const { body, key, scope } = JSON.parse(line);
    const p = JSON.parse(body);
    if (!people.delete(p.id)) continue;
    assert(scope === "public" && key === "Practitioner/" + p.id && p.resourceType === "Practitioner");
    if (p.active === false && workspaceAccounts([p]).length) participants.set(key, p);
  }
  assert(people.size === 0);
  return { participants, roster: hash(JSON.stringify([...participants].sort(([a],[b]) => a < b ? -1 : 1))),
    organizations, ...simulationPolicies(review.units, roles, manifest.rehearsal.roles.observed) };
}

export function approvedPolicies(site: string, plan: ReturnType<typeof simulationPolicies>) {
  assert(Object.hasOwn(sites.sites, site) && config.sites.includes(site));
  assert(hash(plan.transaction) === config.approvedTransaction, "Review changed preview tracker rules or appointments");
  return plan.transaction;
}

// Apply once to a fresh, offline simulation copy *after* profile verification.
// No accounts are created, no names change and the original revisions survive.
// Re-run against a reset copy, never against live or manually maintained data.
export function installSimulation(db: SQL, site: string, plan: ReturnType<typeof previewPolicies>, preview = true) {
  const raw = approvedPolicies(site, plan);
  assert(plan.roster === config.approvedParticipants, "Review changes to simulation participants");
  const changes = parseDecisions(raw);
  const actor = "Practitioner/u-you";
  return executeCommand(db, { scope: authorityScope, actor, preview }, "simulation-setup", raw, async tx => async () => {
    const rows = await tx`select r.key,r.current_version,v.body from resource r join revision v
      on v.key=r.key and v.version=r.current_version where not r.deleted and r.scope='public'
      and r.key in ${tx([...plan.participants.keys()])} order by r.key for update of r`;
    assert(rows.length === plan.participants.size, "Missing simulation participants");
    const target = [];
    for (const row of rows) {
      const person = JSON.parse(row.body);
      assert(isDeepStrictEqual(person, plan.participants.get(row.key)), "Simulation participant changed");
      delete person.meta.versionId;
      delete person.meta.lastUpdated;
      person.active = true;
      target.push({ reference: await stage(tx, person, "public", row.current_version) });
    }
    target.push(...await stageDecisions(tx, actor, changes));
    return { resourceType: "Bundle", type: "transaction", entry: [{
      request: { method: "POST", url: "Provenance" },
      resource: { resourceType: "Provenance", recorded: new Date().toISOString(), target,
        activity: { text: "Simulation participants and tracker permissions" }, agent: [{ who: { reference: actor } }] },
    }] };
  });
}

if (import.meta.main) {
  const [run, pin, site, op, ...extra] = process.argv.slice(2);
  assert(!extra.length && config.sites.includes(site) && ["--review", "--bundle", "--validate", "--install"].includes(op));
  const plan = previewPolicies(run, pin);
  if (op === "--bundle") process.stdout.write(approvedPolicies(site, plan));
  else if (op === "--review") console.log(JSON.stringify({ sha256: plan.sha256, roster: plan.roster,
    participants: plan.participants.size, approved: plan.sha256 === config.approvedTransaction && plan.roster === config.approvedParticipants,
    routes: plan.routes, appointments: plan.appointments }, null, 2));
  else {
    const url = new URL(process.env.STOKE_ENGINE_REHEARSAL!);
    assert(url.hostname === "127.0.0.1" && /^\/journey_[a-f0-9]{32}$/.test(url.pathname) &&
      ["postgres:", "postgresql:"].includes(url.protocol) && !url.search && !url.hash, "Expected isolated preview database");
    const db = new SQL(url.href, { max: 1 });
    try {
      await installSimulation(db, site, plan, op !== "--install");
      console.log(JSON.stringify({ site, installed: op === "--install", sha256: plan.sha256, roster: plan.roster }));
    } finally { await db.close(); }
  }
}
