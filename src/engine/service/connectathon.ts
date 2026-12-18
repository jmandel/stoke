import type { SQL } from "bun";
import { createHash } from "node:crypto";
import { propSystem } from "../../blocks/properties";
import { stampPage } from "../../blocks/stamp";
import { trackTemplateId, trackTemplateSections } from "../../connectathon/pages";
import { sessionTemplate } from "../../connectathon/proposals";
import { scheduleExtension, scheduleLink } from "../../connectathon/schedule";
import { canonicalOf } from "../../forms/model";
import { SYS_SPACE_KEY } from "../../model";
import { pageComposition } from "../../wiki/model";
import { executeCommand } from "../commit";
import { bindEvidence } from "../publication";
import { SearchError } from "../query";
import { parseResource, validateResource } from "../wire";
import { collectionEntry, evidenceFor, homePage, written } from "./collections";
import type { IssueWriter } from "./issueWriter";

export const startEventPath = /^Composition\/([a-zA-Z0-9.-]{1,64})\/\$start-connectathon$/;

function settings(raw: string) {
  try {
    const body = parseResource(raw);
    validateResource(body);
    const fields = body.parameter;
    if (
      body.resourceType !== "Parameters" ||
      body.implicitRules ||
      body.modifierExtension ||
      fields.length !== 3
    )
      throw Error();
    const value = (name: string, key: string) => {
      const p = fields.find((field: any) => field.name === name);
      if (Object.keys(p).some((k) => k !== "name" && k !== key)) throw Error();
      return p[key];
    };
    const number = value("number", "valueInteger");
    const title = value("title", "valueString").trim();
    const zone = value("zone", "valueString");
    if (
      !Number.isInteger(number) ||
      number < 1 ||
      number > 99999 ||
      !title ||
      title.length > 200 ||
      /[\r\n]/.test(title) ||
      !/^[A-Za-z][A-Za-z0-9_+\-/]*$/.test(zone)
    )
      throw Error();
    new Intl.DateTimeFormat("en", { timeZone: zone });
    return { number, title, zone };
  } catch {
    throw new SearchError(
      "Provide a Connectathon number (1–99999), a title up to 200 characters and an IANA time zone.",
      422
    );
  }
}

// One published page, one track template and one open schedule. No prior event
// content, track ids or answers are copied into the new event.
export async function startConnectathon(db: SQL, ctx: IssueWriter, req: Request, parent: string) {
  const raw = await req.text();
  const { number, title, zone } = settings(raw);
  const result = await executeCommand(
    db,
    {
      scope: "public",
      actor: ctx.actor,
      base: ctx.base,
      requiredCheck: ctx.requiredCheck,
      bindEvidence,
    },
    "start-connectathon",
    raw,
    async (tx) => {
      await tx`select generation from decision_guard for share`;
      const home = await homePage(tx, await ctx.access(tx), parent, true);
      if (!home.editDocument) throw new SearchError("Choose an editable public parent page.", 403);
      const space = /^Group\/([a-zA-Z0-9.-]{1,64})$/.exec(home.subject ?? "")?.[1];
      if (!space) throw new SearchError("Missing parent space.", 422);
      const [group] = await tx`select r.key from resource r join term t on r.key=t.key
        where r.key=${home.subject} and r.scope='public' and not r.deleted
        and t.code='identifier' and t.system=${SYS_SPACE_KEY} for share of r`;
      if (!group) throw new SearchError("Choose a page in a public space.", 403);
      // Check legacy ids too. The deterministic id and conditional creates
      // handle concurrent requests and prevent a second schedule on retry.
      const id =
        "ct-" +
        createHash("sha256")
          .update(space + "/" + number)
          .digest("hex")
          .slice(0, 24);
      const numStr = String(number);
      const [prior] = await tx`select r.key from term t join resource r using(key)
        join revision v on v.key=r.key and v.version=r.current_version
        where t.code='property' and t.system=${propSystem("connectathon-number")}
          and t.folded_digest=md5(lower(${numStr}))::uuid and t.value=${numStr}
        and r.scope='public' and not r.deleted and r.kind='Composition'
        and v.body::jsonb #>> '{subject,reference}'=${home.subject}
        and v.body::jsonb->>'status' in ('final','amended') limit 1`;
      if (prior) throw new SearchError("This Connectathon number already exists in this space.", 409);
      const author = ctx.actor.slice("Practitioner/".length);
      const directory = { event: id, zone, tracks: {} };
      const q = sessionTemplate(directory, space, ctx.actor, title + " session proposals");
      const schedule = collectionEntry(
        {
          id: "fc-" + id,
          title: q.title!,
          home: id,
          questionnaire: canonicalOf(q),
          status: "open",
          submit: "signed-in-readers",
          amend: "author",
          visibility: "readers",
        },
        ctx.actor,
        null
      );
      schedule.resource.extension.push(scheduleExtension(directory));
      const event = stampPage(
        pageComposition({
          id,
          space,
          author,
          title,
          parent,
          sections: [
            {
              code: "summary",
              markdown:
                "Start a track page to describe what you want to test. Publish it so others can join your track or propose a session for it.",
            },
            {
              title: "Properties",
              code: "properties",
              markdown: "- Connectathon number: " + number,
            },
          ],
        }),
        { person: () => undefined, links: [] }
      );
      event.extension.push({
        url: scheduleLink,
        valueReference: { reference: schedule.request.url },
      });
      const template = pageComposition({
        id: trackTemplateId(id),
        space,
        author,
        title: title + " track",
        type: "wiki-template",
        sections: trackTemplateSections({}),
      });
      const create = (resource: any) => ({
        resource,
        request: {
          method: "PUT",
          url: resource.resourceType + "/" + resource.id,
          ifNoneMatch: "*",
        },
      });
      const resources = [create(event), create(template), create(q), schedule];
      return () => ({
        resourceType: "Bundle",
        type: "transaction",
        entry: [...resources, ...resources.map((x) => evidenceFor(ctx, x.request.url, true))],
      });
    }
  );
  return written(result, ctx, true);
}
