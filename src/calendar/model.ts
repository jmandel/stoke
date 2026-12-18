import { NS } from "../model";
import { maxCallMinutes } from "./types";
import type { Call, Rule } from "./types";

const root = NS + "/StructureDefinition/calendar-";
const r5 = "http://hl7.org/fhir/5.0/StructureDefinition/extension-Appointment.";
const sourceSystem = "https://www.hl7.org/concalls/CallDetails.cfm";
const groupSystem = "https://www.hl7.org/concalls/wgId";
const localGroupSystem = NS + "/sid/calendar-host";
export const audienceUrl = root + "audience";
export const zone = "America/New_York";
const eastern = new Intl.DateTimeFormat("en-US", {
  timeZone: zone,
  weekday: "long",
  day: "numeric",
});
const coding = (system: string, code: string) => ({
  coding: [{ system, code }],
});
const field = (r: any, url: string) =>
  r.extension?.find((x: any) => x.url === url);

/** Native PG RLS scope for a calendar call: public, or space members/chairs scope. */
export function callScope(call: Pick<Call, "audience" | "owner" | "space">): string {
  if (call.audience === "public") return "public";
  const group = call.space
    ? /^\d+$/.test(call.owner)
      ? "cf-" + call.space.toLowerCase()
      : call.owner
    : call.owner;
  return `calendar:${call.audience}:${group}`;
}

function template(start: string, rule: Rule) {
  if (rule.frequency === "dates") return { url: root + "listed-through", valueDate: rule.until };
  const parts = eastern.formatToParts(new Date(start));
  const weekday = parts.find((p) => p.type === "weekday")!.value.toLowerCase();
  const day = Number(parts.find((p) => p.type === "day")!.value);
  const monthly = rule.frequency === "monthly";
  const interval =
    rule.frequency === "fortnightly"
      ? 2
      : rule.frequency === "fourweekly"
      ? 4
      : 1;
  return {
    url: r5 + "recurrenceTemplate",
    extension: [
      {
        url: "timezone",
        valueCodeableConcept: coding("https://www.iana.org/time-zones", zone),
      },
      {
        url: "recurrenceType",
        valueCodeableConcept: coding(
          "http://unitsofmeasure.org",
          monthly ? "mo" : "wk"
        ),
      },
      { url: "lastOccurrenceDate", valueDate: rule.until },
      monthly
        ? {
            url: "monthlyTemplate",
            extension: [
              { url: "monthInterval", valuePositiveInt: 1 },
              {
                url: "dayOfWeek",
                valueCoding: {
                  system: "http://hl7.org/fhir/days-of-week",
                  code: weekday.slice(0, 3),
                },
              },
              {
                url: "nthWeekOfMonth",
                valueCoding: {
                  system: "http://hl7.org/fhir/week-of-month",
                  code: ["first", "second", "third", "fourth", "last"][
                    Math.floor((day - 1) / 7)
                  ],
                },
              },
            ],
          }
        : {
            url: "weeklyTemplate",
            extension: [
              { url: weekday, valueBoolean: true },
              { url: "weekInterval", valuePositiveInt: interval },
            ],
          },
    ],
  };
}
function ruleOf(r: any): Rule | undefined {
  const listed = field(r, root + "listed-through")?.valueDate;
  if (listed) return { frequency: "dates", until: listed };
  const t = field(r, r5 + "recurrenceTemplate");
  if (!t) return;
  const weekly = field(t, "weeklyTemplate");
  const until = field(t, "lastOccurrenceDate")?.valueDate;
  const interval = weekly && field(weekly, "weekInterval")?.valuePositiveInt;
  if (!until || (!weekly && !field(t, "monthlyTemplate"))) return;
  return {
    until,
    frequency: !weekly
      ? "monthly"
      : interval === 2
      ? "fortnightly"
      : interval === 4
      ? "fourweekly"
      : "weekly",
  };
}

/**
 * Serialize a calendar Call as a plain FHIR Appointment. Visibility for non-public
 * audiences ("members" | "chairs") is enforced by native PostgreSQL RLS (`callScope(call)`),
 * never by application-layer encryption.
 */
export function toAppointment(call: Call, secretOrIndex?: string | number, index?: number): any {
  if (call.minutes > maxCallMinutes) throw Error("Calendar calls cannot exceed 24 hours");
  const resolvedIndex = typeof secretOrIndex === "number" ? secretOrIndex : index;
  const {
    id,
    owner,
    ownerName,
    space,
    series,
    rule,
    reason,
    cancelled,
    source,
    isTemplate,
  } = call;
  const slot = call.recurrenceId ?? resolvedIndex;
  if (isTemplate) {
    if (
      !rule ||
      series ||
      slot !== undefined ||
      cancelled ||
      source ||
      call.changed
    )
      throw Error(
        "A recurrence template needs a rule and cannot be a dated occurrence"
      );
  } else if (
    rule ||
    series === id ||
    !!series !== (slot !== undefined) ||
    (slot !== undefined && (!Number.isSafeInteger(slot) || slot < 1))
  )
    throw Error(
      "Recurring dates need a template reference and positive occurrence number"
    );
  const participant = [
    {
      type: [coding(NS + "/CodeSystem/calendar-participant", "host")],
      status: "accepted",
    },
  ];
  const base = { resourceType: "Appointment", id, participant };
  const external = /^\d+$/.test(owner);
  const host = {
    reference: space
      ? "Group/" + (external ? "cf-" + space.toLowerCase() : owner)
      : undefined,
    identifier: {
      system: external ? groupSystem : localGroupSystem,
      value: owner,
    },
    display: ownerName,
  };
  const ext: any[] = [{ url: root + "owner", valueReference: host }];
  if (call.audience !== "public") {
    ext.push({ url: audienceUrl, valueCode: call.audience });
  }
  if (space) ext.push({ url: root + "space", valueString: space });
  if (call.list) ext.push({ url: root + "list", valueString: call.list });
  for (const invite of call.invites ?? []) {
    ext.push({
      url: root + "invited-list",
      extension: [
        {
          url: "owner",
          valueIdentifier: {
            system: /^\d+$/.test(invite.owner) ? groupSystem : localGroupSystem,
            value: invite.owner,
          },
        },
        { url: "list", valueString: invite.list },
      ],
    });
  }
  if (call.join) ext.push({ url: root + "web", valueUrl: call.join });
  if (rule) ext.push(template(call.start, rule));
  if (series)
    ext.push({
      url: r5 + "originatingAppointment",
      valueReference: { reference: "Appointment/" + series },
    });
  if (slot) ext.push({ url: r5 + "recurrenceId", valuePositiveInt: slot });
  if (call.changed)
    ext.push({ url: r5 + "occurrenceChanged", valueBoolean: true });
  const period = {
    start: call.start,
    end: new Date(Date.parse(call.start) + call.minutes * 60000).toISOString(),
  };
  return {
    ...base,
    extension: ext,
    identifier: source
      ? [{ system: sourceSystem, value: String(source) }]
      : undefined,
    status: isTemplate ? "proposed" : cancelled ? "cancelled" : "booked",
    cancelationReason: cancelled && reason ? { text: reason } : undefined,
    description: call.title,
    ...(isTemplate ? { requestedPeriod: [period] } : period),
    minutesDuration: call.minutes || undefined,
    comment: call.notes || undefined,
  };
}

export function fromAppointment(r: any, _secret?: string): Call | null {
  if (r?.resourceType !== "Appointment" || !r.id) return null;
  const meta = {
    id: r.id,
    version: r.meta?.versionId ?? "",
    updated: r.meta?.lastUpdated,
  };
  const host = field(r, root + "owner")?.valueReference;
  const rule = ruleOf(r);
  const isTemplate =
    r.status === "proposed" &&
    !!rule &&
    !r.start &&
    !r.end &&
    r.requestedPeriod?.length === 1;
  const start = isTemplate ? r.requestedPeriod[0].start : r.start;
  if (
    !host?.identifier?.value ||
    !start ||
    (!r.minutesDuration && !field(r, root + "source-minutes")) ||
    (!isTemplate && !["booked", "cancelled"].includes(r.status))
  )
    return null;
  const rawAudience = field(r, audienceUrl)?.valueCode ?? "public";
  if (rawAudience !== "public" && rawAudience !== "members" && rawAudience !== "chairs")
    return null;
  const source = r.identifier?.find(
    (i: any) => i.system === sourceSystem
  )?.value;
  const invites = (r.extension ?? [])
    .filter((e: any) => e.url === root + "invited-list")
    .map((e: any) => ({
      owner: field(e, "owner")?.valueIdentifier?.value,
      list: field(e, "list")?.valueString,
    }))
    .filter((i: any) => i.owner && i.list);
  const parent = field(r, r5 + "originatingAppointment")?.valueReference
    ?.reference;
  if (isTemplate && (parent || source || field(r, r5 + "recurrenceId")))
    return null;
  return {
    ...meta,
    ...(isTemplate ? { isTemplate: true } : {}),
    owner: host.identifier.value,
    ownerName: host.display,
    space: field(r, root + "space")?.valueString,
    source: source ? Number(source) : undefined,
    title: r.description,
    start: new Date(start).toISOString(),
    minutes: r.minutesDuration ?? 0,
    audience: rawAudience,
    cancelled: r.status === "cancelled",
    reason: r.cancelationReason?.text,
    list: field(r, root + "list")?.valueString,
    ...(invites.length ? { invites } : {}),
    join: field(r, root + "web")?.valueUrl,
    notes: r.comment,
    // Preserve the legacy origin shape when comparing pre-migration fingerprints.
    series: rule && !isTemplate ? r.id : parent?.replace(/^Appointment\//, ""),
    rule,
    recurrenceId: field(r, r5 + "recurrenceId")?.valuePositiveInt,
    changed: field(r, r5 + "occurrenceChanged")?.valueBoolean,
  };
}
