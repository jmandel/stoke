// Read-only projection for Basic/$tracker-rules. Keep the transport FHIR R4
// Parameters so clients can navigate references and inspect typed values.
export type TrackerRef = { reference: string; name: string; active: boolean };
export type TrackerRule = {
  action: string;
  label: string;
  supported: boolean;
  state: "enabled" | "disabled" | "missing" | "invalid";
  reference?: string;
  version?: string;
  mode?: "assigned-unit" | "any-eligible-chair";
  allowAssignee: boolean;
  signedIn: boolean;
  triage: boolean;
  directOnly: boolean;
  groups: TrackerRef[];
  people: TrackerRef[];
};
export type TrackerReview = {
  key: string;
  name: string;
  reference: string;
  rules: TrackerRule[];
  firstAssignment: TrackerRef[];
  firstChairs: TrackerRef[];
  firstNamed: TrackerRef[];
};
export type TrackerRules = {
  asOf: string;
  intakeEnabled: boolean;
  trackers: TrackerReview[];
  appointments: {
    person: TrackerRef;
    group: TrackerRef;
    role: "chair" | "cochair";
    start: string;
    end: string;
    version: string;
    reference: string;
  }[];
};

const flag = (name: string, valueBoolean: boolean) => ({ name, valueBoolean });
const ref = (name: string, reference: string, display?: string) =>
  ({ name, valueReference: { reference, display } });
const endpoint = (name: string) => (r: TrackerRef) =>
  ({ name, part: [ref("target", r.reference, r.name), flag("active", r.active)] });
export function encodeTrackerRules({ asOf, intakeEnabled, trackers, appointments }: TrackerRules) {
  return {
    resourceType: "Parameters",
    parameter: [
      { name: "asOf", valueInstant: asOf },
      flag("intakeEnabled", intakeEnabled),
      ...trackers.map(t => ({ name: "tracker", part: [
        ref("target", t.reference, t.name), { name: "key", valueString: t.key },
        ...t.firstChairs.map(endpoint("firstChair")),
        ...t.firstNamed.map(endpoint("firstNamed")),
        ...t.firstAssignment.map(endpoint("firstAssignment")),
        ...t.rules.map(r => ({ name: "rule", part: [
          { name: "action", valueCode: r.action }, { name: "label", valueString: r.label },
          { name: "state", valueCode: r.state }, flag("supported", r.supported),
          ...(r.reference ? [ref("policy", r.reference), { name: "version", valueId: r.version }] : []),
          ...(r.mode ? [{ name: "mode", valueCode: r.mode }] : []),
          flag("allowAssignee", r.allowAssignee), flag("signedIn", r.signedIn), flag("triage", r.triage),
          ...(r.directOnly ? [flag("directOnly", true)] : []),
          ...r.groups.map(endpoint("group")), ...r.people.map(endpoint("person")),
        ] })),
      ] })),
      ...appointments.map(a => ({ name: "appointment", part: [
        ref("target", a.reference), { name: "version", valueId: a.version },
        endpoint("person")(a.person), endpoint("group")(a.group),
        { name: "role", valueCode: a.role }, { name: "start", valueDate: a.start }, { name: "end", valueDate: a.end },
      ] })),
    ],
  };
}

export function decodeTrackerRules(raw: any): TrackerRules {
  if (raw?.resourceType !== "Parameters") throw Error("Expected tracker rules");
  const all = (parts: any[], name: string) => parts.filter(p => p.name === name);
  const one = (parts: any[], name: string) => all(parts, name)[0];
  function readRef({ part }: any): TrackerRef {
    const { reference, display } = one(part, "target").valueReference;
    return { reference, name: display, active: one(part, "active").valueBoolean };
  }
  const p = raw.parameter;
  return {
    asOf: one(p, "asOf").valueInstant,
    intakeEnabled: one(p, "intakeEnabled").valueBoolean,
    trackers: all(p, "tracker").map(({ part }) => ({
      key: one(part, "key").valueString,
      reference: one(part, "target").valueReference.reference,
      name: one(part, "target").valueReference.display,
      firstChairs: all(part, "firstChair").map(readRef),
      firstNamed: all(part, "firstNamed").map(readRef),
      firstAssignment: all(part, "firstAssignment").map(readRef),
      rules: all(part, "rule").map(({ part }) => ({
        action: one(part, "action").valueCode,
        label: one(part, "label").valueString,
        state: one(part, "state").valueCode,
        supported: one(part, "supported").valueBoolean,
        reference: one(part, "policy")?.valueReference.reference,
        version: one(part, "version")?.valueId,
        mode: one(part, "mode")?.valueCode,
        allowAssignee: one(part, "allowAssignee").valueBoolean,
        signedIn: one(part, "signedIn").valueBoolean,
        triage: one(part, "triage").valueBoolean,
        directOnly: one(part, "directOnly")?.valueBoolean === true,
        groups: all(part, "group").map(readRef),
        people: all(part, "person").map(readRef),
      })),
    })),
    appointments: all(p, "appointment").map(({ part }) => ({
      reference: one(part, "target").valueReference.reference,
      version: one(part, "version").valueId,
      group: readRef(one(part, "group")),
      person: readRef(one(part, "person")),
      role: one(part, "role").valueCode,
      start: one(part, "start").valueDate,
      end: one(part, "end").valueDate,
    })),
  };
}
