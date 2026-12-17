// Provision an offline simulation after the common database is restored.
// No login, chair appointment, ballot entry or private-space membership is created.
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { SQL } from "bun";
import sites from "../deploy/ingestion.json";
import config from "../deploy/preview-trackers.json";
import { adminRoster } from "../src/engine/access/admin";
import { authorityScope } from "../src/engine/access/policy";
import { stage } from "../src/engine/access/stage";
import { executeCommand } from "../src/engine/commit";
import { parseResource } from "../src/engine/wire";
import { EXT_FORM, ownerOf, type Questionnaire, type QItem } from "../src/forms/model";
import { NS, demoDefaultTag, practitionerToUser } from "../src/model";
import { identityStewards, reviewScope } from "../src/community/account";
import { identityDefinitions } from "../src/community/identityReview";
import { membershipRoster } from "../src/community/membership";
import { unitRoster } from "../src/community/unitHome";
import { adminGroup, administrators } from "../src/workflow/access";
import { policyFor } from "../src/community/authority";
import { stageDecisions } from "./engine-decision-provision";
import { feedbackPolicies } from "./engine-preview-feedback";

const actor = "Practitioner/u-you";
export const previewAdmin = {
  resourceType: "Practitioner", id: "preview-admin", active: true,
  name: [{ text: "Demo Super Admin" }],
  meta: { tag: [{ system: "urn:stoke:demo", code: "super-admin" }] },
};
const admin = "Practitioner/" + previewAdmin.id;

// Ordinary, versioned forms owned by the selectable demo administrator.
// They have no workflow, issue mapping, anonymous submission grant or sample answers.
export function previewForms(): Questionnaire[] {
  const form = (key: string, title: string, description: string, item: QItem[]): Questionnaire => ({
    resourceType: "Questionnaire", id: "preview-" + key + "-v1",
    url: NS + "/Questionnaire/preview-" + key, version: "1", status: "active",
    title: "Sample · " + title, description: description + " Responses are visible in this demo and do not file an official HL7 request.",
    publisher: previewAdmin.name[0].text,
    extension: [{ url: EXT_FORM.owner, valueReference: { reference: admin } }],
    item,
  });
  return [
    form("project-scope", "Project scope statement", "Outline a project for discussion with the sponsoring work group.", [
      { linkId: "project", type: "string", text: "Project name", required: true },
      { linkId: "sponsor", type: "string", text: "Sponsoring work group", required: true },
      { linkId: "need", type: "text", text: "Who needs this project and why?", required: true },
      { linkId: "scope", type: "text", text: "What will the project deliver? What is out of scope?" },
      { linkId: "target", type: "date", text: "Target date for the first draft" },
    ]),
    form("publication", "Publication request", "Record a proposed publication for review.", [
      { linkId: "title", type: "string", text: "Specification title", required: true },
      { linkId: "version", type: "string", text: "Release or version", required: true },
      { linkId: "url", type: "url", text: "Link to the draft" },
      { linkId: "review", type: "text", text: "What approvals or changes are still needed?" },
    ]),
    form("meeting-feedback", "Meeting feedback", "Help the facilitator plan the next meeting.", [
      { linkId: "meeting", type: "string", text: "Meeting name", required: true },
      { linkId: "date", type: "date", text: "Meeting date" },
      { linkId: "worked", type: "text", text: "What was most useful?", required: true },
      { linkId: "next", type: "text", text: "What should we cover or change next time?" },
    ]),
  ];
}

export function operatorRoster(enabled: boolean) {
  return { ...identityStewards(enabled ? [actor, admin] : [actor]), id: adminRoster.slice(6) };
}

// Install picker or forms separately on existing previews. Never replay grant
// provisioning against policies that operators may have changed since setup.
export function installPreviewAdmin(db: SQL, site: string, preview = true, part: "all" | "picker" | "forms" = "all") {
  assert(site === "woodear" || site === "stoke", "Unknown preview site");
  const enabled = sites.sites[site].demoSuperAdmin;
  assert(typeof enabled === "boolean");
  const unchanged = new Error("Already installed");
  const activity = { picker: "Preview picker default", forms: "Preview starter forms", all: "Preview administrator setup" }[part];
  return executeCommand(db, { scope: authorityScope, actor, preview }, "preview-" + part,
    JSON.stringify({ site, enabled }), async tx => async () => {
      const [user] = await tx`select r.current_version,v.body from resource r join revision v on r.key=v.key and r.current_version=v.version
        where r.key=${actor} and r.scope='public' and not r.deleted for update of r`;
      const participant = user && parseResource(user.body);
      assert(participant && participant.active !== false, "Missing active demo account");
      const target: { reference: string }[] = [];
      const add = async (body: any, scope = authorityScope, prior = 0) => {
        target.push({ reference: await stage(tx, body, scope, prior) });
      };
      if (part !== "forms" && !practitionerToUser(participant).demoDefault) {
        const { lastUpdated, versionId, tag = [], ...meta } = participant.meta ?? {};
        participant.meta = { ...meta, tag: [...tag, demoDefaultTag] };
        await add(participant, "public", user.current_version);
      }
      if (part === "all" && enabled) await add(previewAdmin, "public");
      if (part === "all") await add(operatorRoster(enabled));
      if (part === "all" && enabled) {
        await add(identityStewards([admin]));
        for (const roster of [unitRoster, membershipRoster])
          await add({ ...identityStewards([admin]), id: roster.slice(6) });
        for (const definition of identityDefinitions())
          await stage(tx, definition, reviewScope);

        // The legacy directory and calendar read this public roster separately.
        const [group] = await tx`select r.current_version,v.body from resource r join revision v
          on r.key=v.key and r.current_version=v.version
          where r.key=${"Group/" + adminGroup} and r.scope='public' and not r.deleted for update of r`;
        const roster = group && JSON.parse(group.body);
        assert(administrators(roster).includes("u-you"), "Expected preview issue administrator roster");
        roster.member.push({ entity: { reference: admin } });
        await add(roster, "public", group.current_version);

        // Only extend the initial preview policies. Do not overwrite later decisions.
        const changes = [];
        for (const key of config.feedback) {
          const rows = await tx`select r.current_version,v.body from resource r join revision v
            on r.key=v.key and r.current_version=v.version where r.scope=${authorityScope}
            and r.kind='Basic' and not r.deleted and v.body::jsonb#>>'{subject,reference}'=${"Basic/tracker-" + key.toLowerCase()}
            for update of r`;
          const current: any[] = rows.map((r: { body: string }) => JSON.parse(r.body));
          const { eligible } = policyFor(current, "Basic/tracker-" + key.toLowerCase());
          const expected = feedbackPolicies(key, eligible);
          const updated = feedbackPolicies(key, eligible, [admin]);
          for (const prior of expected) {
            const row = current.find(r => r.id === prior.id);
            assert(row && row.meta.versionId === "1", "Expected initial preview policy");
            const { meta, ...body } = row;
            assert(isDeepStrictEqual(prior, body), "Review changed tracker policy before installation");
          }
          changes.push(...updated.map(resource => ({ resource, version: 1 })));
        }
        target.push(...await stageDecisions(tx, actor, changes));
      }
      if (part === "forms" || (part === "all" && enabled)) {
        const [owner] = await tx`select v.body from resource r join revision v on r.key=v.key and r.current_version=v.version
          where r.key=${admin} and r.scope='public' and not r.deleted for share of r`;
        assert(enabled && owner && practitionerToUser(parseResource(owner.body)).demoAdmin, "Missing preview administrator");
        for (const form of previewForms()) {
          // Do not revive deleted forms, revert edits or disturb responses on a retry.
          const [existing] = await tx`select r.scope,r.deleted,v.body from resource r join revision v
            on r.key=v.key and r.current_version=v.version where r.key=${"Questionnaire/" + form.id} for share of r`;
          if (!existing) await add(form, "public");
          else if (!existing.deleted) {
            const q = parseResource(existing.body);
            assert(existing.scope === "public" && q.url === form.url && q.version === form.version &&
              ownerOf(q) === previewAdmin.id, "Starter form ID already in use");
            // Upgrade only the original, untouched seed. No changes to questions or answer links.
            const {meta, ...body} = q;
            if (meta?.versionId === "1" && isDeepStrictEqual(body, {...form, title: form.title!.slice("Sample · ".length)}))
              await add(form, "public", 1);
          }
        }
      }
      if (!target.length) throw unchanged;
      return { resourceType: "Bundle", type: "transaction", entry: [{
        request: { method: "POST", url: "Provenance" },
        resource: { resourceType: "Provenance", recorded: new Date().toISOString(), target,
          activity: { text: activity }, agent: [{ who: { reference: actor } }] },
      }] };
    }).catch(error => {
      if (error !== unchanged) throw error;
    });
}

if (import.meta.main) {
  const [site, flag, ...extra] = process.argv.slice(2);
  const url = new URL(process.env.STOKE_ENGINE_REHEARSAL!);
  assert(process.env.STOKE_DEMO === "1" && url.hostname === "127.0.0.1" &&
    ["postgres:", "postgresql:"].includes(url.protocol) && /^\/journey_[a-f0-9]{32}$/.test(url.pathname) &&
    !url.search && !url.hash && !extra.length && /^--(validate|install)(-picker|-forms)?$/.test(flag),
    "Expected a disposable preview, site and --validate or --install with optional -picker or -forms");
  const db = new SQL(url.href, { max: 1 });
  try {
    const preview = flag.startsWith("--validate");
    const part = flag.endsWith("-picker") ? "picker" : flag.endsWith("-forms") ? "forms" : "all";
    await installPreviewAdmin(db, site, preview, part);
    console.log(site, preview ? "Validated without saving" : "Installed", part === "all" ? "preview grants and forms" : part);
  } finally { await db.close(); }
}
