// Populated R4 search fixtures. Explicit cases for the Stoke types, common
// metadata and narrative probes on every other catalog type.
import { beforeAll, describe, expect, test } from "bun:test";
import { seed, type Access } from "../store";
import { base, idsOf, searchFixture } from "./search-fixture";
import type { capability } from "../capability";
import { validateResource } from "../wire";
import wire from "../wire/r4.json";
import { hasNarrative } from "./traversal";
import { TRACK_EVENT } from "../../connectathon/model";
import { collectionReferenceUrl } from "../../forms/collection";
import { COMMUNITY, EXT, NS } from "../../model";
import { EXT_PAGE } from "../../wiki/model";
import { EXT_PROP } from "../../blocks/properties";
import { EXT_ACTION } from "../../blocks/checklist";
import { EXT_MENTION } from "../../blocks/model";
import { MEETING_EXT } from "../../meetings/model";
const dsn = process.env.ENGINE_TEST_DB;

type ParamCase = {
  value: string;
  // Optional overrides for type-specific modifier checks
  contains?: string;
  exactWrongCase?: string;
  textPrefix?: string;
  ofType?: string;
  refIdentifier?: string;
  typedMod?: { type: string; id: string };
  uriBelow?: string;
  uriAbove?: string;
  dateEq?: string;
  dateGtMiss?: string;
  numEq?: string;
  numGtMiss?: string;
  skipMissingTrue?: boolean; // when neg also populates this mandatory/derived field
};

type TypeFixture = {
  pos: Record<string, any>;
  neg: Record<string, any>;
  hid: Record<string, any>;
  params: Record<string, ParamCase>;
};

describe.skipIf(!dsn)("R4-604 Populated capability inventory", () => {
  const reader = searchFixture();
  const publicGrant: Access = { actor: "cap-reader", epoch: "1", scopes: ["public"] };
  const allGrant: Access = { actor: "cap-admin", epoch: "1", scopes: ["public", "private"] };

  const posUpdated = "2025-06-15T12:00:00Z";
  const negUpdated = "2024-01-01T00:00:00Z";
  const posProfile = "https://example.org/profiles/cap/pos|1.0";
  const negProfile = "https://example.org/profiles/cap/neg|1.0";
  const posSource = "https://example.org/sources/cap/pos/item";
  const negSource = "https://example.org/sources/cap/neg/item";
  const capCs = "http://example.org/cs/cap";
  const idTypeSys = "http://example.org/id-type";
  const wgSys = "https://stoke.exe.xyz/fhir/field/workgroup";
  const propSys = "https://stoke.exe.xyz/fhir/property/status";

  const makeMeta = (kind: "pos" | "neg") =>
    kind === "pos"
      ? {
          lastUpdated: posUpdated,
          profile: [posProfile],
          source: posSource,
          security: [{ system: capCs, code: "SEC-POS", display: "Confidential Positive" }],
          tag: [{ system: capCs, code: "TAG-POS", display: "Priority Positive" }],
        }
      : {
          lastUpdated: negUpdated,
          profile: [negProfile],
          source: negSource,
          security: [{ system: capCs, code: "SEC-NEG", display: "Public Negative" }],
          tag: [{ system: capCs, code: "TAG-NEG", display: "Routine Negative" }],
        };

  const makeText = (kind: "pos" | "neg", label: string) => ({
    status: "generated",
    div: `<div xmlns="http://www.w3.org/1999/xhtml">${kind === "pos" ? "AlphaSignal" : "BetaQuiet"} ${label}</div>`,
  });

  const makeId = (kind: "pos" | "neg", tag: string) => ({
    type: {
      coding: [{ system: idTypeSys, code: kind === "pos" ? "MRN" : "ALT", display: kind === "pos" ? "Medical Record" : "Alternate" }],
      text: kind === "pos" ? "Medical Record" : "Alternate",
    },
    system: "urn:cap:id",
    value: `${tag}-${kind}`,
  });

  const makeCode = (code: string, display: string) => ({
    coding: [{ system: capCs, code, display }],
    text: display,
  });

  const makeRef = (reference: string, idVal?: string) => ({
    reference,
    ...(idVal ? { identifier: { system: "urn:cap:refid", value: idVal } } : {}),
  });

  function buildCommonParams(type: string, posId: string): Record<string, ParamCase> {
    return {
      _id: { value: posId, skipMissingTrue: true },
      _lastUpdated: {
        value: posUpdated,
        dateEq: "eq2025-06-15T12:00:00Z",
        dateGtMiss: "gt2025-07-01",
        skipMissingTrue: true,
      },
      _profile: {
        value: posProfile,
        uriBelow: "https://example.org/profiles/cap/pos|1",
        skipMissingTrue: true,
      },
      _security: {
        value: `${capCs}|SEC-POS`,
        textPrefix: "confidential",
        skipMissingTrue: true,
      },
      _source: {
        value: posSource,
        uriBelow: "https://example.org/sources/cap/pos",
        uriAbove: "https://example.org/sources/cap/pos/item/leaf",
        skipMissingTrue: true,
      },
      _tag: {
        value: `${capCs}|TAG-POS`,
        textPrefix: "priority",
        skipMissingTrue: true,
      },
      ...(hasNarrative(type) && { _text: { value: `AlphaSignal ${type}`, skipMissingTrue: true } }),
      _filter: { value: "_tag eq TAG-POS", skipMissingTrue: true },
    };
  }

  // Clone pos with a private id for the hidden fixture so every positive query
  // matches both pos and hid under allGrant, and ONLY pos under publicGrant.
  function withHidden(pos: Record<string, any>, neg: Record<string, any>, params: Record<string, ParamCase>): TypeFixture {
    for (const [kind, row] of [["pos", pos], ["neg", neg]] as const) {
      row.meta = makeMeta(kind);
      if (hasNarrative(row.resourceType)) row.text = makeText(kind, row.resourceType);
    }
    const hid = structuredClone(pos);
    hid.id = pos.id.replace(/-pos$/, "-hid");
    return {
      pos,
      neg,
      hid,
      params: { ...buildCommonParams(pos.resourceType, pos.id), ...params },
    };
  }

  const fixtures: Record<string, TypeFixture> = {
    Appointment: withHidden(
      {
        resourceType: "Appointment",
        id: "appt-pos",
        identifier: [makeId("pos", "appt")],
        status: "booked",
        serviceCategory: [makeCode("POS-CODE", "Positive ServiceCategory")],
        serviceType: [makeCode("POS-CODE", "Positive ServiceType")],
        appointmentType: makeCode("POS-CODE", "Positive ApptType"),
        supportingInformation: [makeRef("Basic/basic-pos", "ref-appt-info")],
        start: "2025-06-20T10:00:00Z",
        end: "2025-06-20T11:00:00Z",
        participant: [
          { actor: makeRef("Practitioner/prac-pos", "ref-appt"), status: "accepted" },
          { actor: makeRef("Location/loc-pos", "ref-appt-loc"), status: "accepted" },
        ],
      },
      {
        resourceType: "Appointment",
        id: "appt-neg",
        status: "cancelled",
        participant: [{ status: "declined" }],
      },
      {
        actor: { value: "Practitioner/prac-pos", typedMod: { type: "Practitioner", id: "prac-pos" }, refIdentifier: "urn:cap:refid|ref-appt" },
        "appointment-type": { value: `${capCs}|POS-CODE`, textPrefix: "positive" },
        date: { value: "2025-06-20", dateEq: "eq2025-06-20T10:00:00Z", dateGtMiss: "gt2025-07-01" },
        identifier: { value: "urn:cap:id|appt-pos", ofType: `${idTypeSys}|MRN|appt-pos`, textPrefix: "medical" },
        location: { value: "Location/loc-pos", typedMod: { type: "Location", id: "loc-pos" }, refIdentifier: "urn:cap:refid|ref-appt-loc" },
        "part-status": { value: "accepted", skipMissingTrue: true },
        practitioner: { value: "Practitioner/prac-pos", typedMod: { type: "Practitioner", id: "prac-pos" }, refIdentifier: "urn:cap:refid|ref-appt" },
        "service-category": { value: `${capCs}|POS-CODE`, textPrefix: "positive" },
        "service-type": { value: `${capCs}|POS-CODE`, textPrefix: "positive" },
        status: { value: "booked", skipMissingTrue: true },
        "supporting-info": { value: "Basic/basic-pos", typedMod: { type: "Basic", id: "basic-pos" }, refIdentifier: "urn:cap:refid|ref-appt-info" },
      }
    ),
    Basic: withHidden(
      {
        resourceType: "Basic",
        id: "basic-pos",
        identifier: [makeId("pos", "basic")],
        code: makeCode("POS-CODE", "Positive Basic"),
        subject: makeRef("Patient/pat-pos", "ref-basic-subj"),
        created: "2025-06-18",
        author: makeRef("Practitioner/prac-pos", "ref-basic-auth"),
        extension: [
          { url: NS + "/StructureDefinition/collection-home", valueReference: { reference: "Composition/comp-pos" } },
          { url: NS + "/StructureDefinition/collection-questionnaire", valueCanonical: "https://example.org/Questionnaire/cap/intake|2.1.0" },
          { url: EXT.trackerWorkflow, valueReference: { reference: "Basic/basic-neg" } },
          { url: COMMUNITY.relatedSpace, valueReference: { reference: "Group/grp-pos" } },
          { url: EXT.trackerFieldSet, valueReference: { reference: "Basic/basic-neg" } },
          { url: MEETING_EXT.kind, valueCode: "wgm" },
          { url: MEETING_EXT.period, valuePeriod: { start: "2025-06-18", end: "2025-06-22" } },
        ],
      },
      {
        resourceType: "Basic",
        id: "basic-neg",
        code: makeCode("NEG-CODE", "Negative Basic"),
      },
      {
        author: { value: "Practitioner/prac-pos", typedMod: { type: "Practitioner", id: "prac-pos" }, refIdentifier: "urn:cap:refid|ref-basic-auth" },
        code: { value: `${capCs}|POS-CODE`, textPrefix: "positive", skipMissingTrue: true },
        created: { value: "2025-06-18", dateEq: "eq2025-06-18", dateGtMiss: "gt2025-07-01" },
        identifier: { value: "urn:cap:id|basic-pos", ofType: `${idTypeSys}|MRN|basic-pos`, textPrefix: "medical" },
        patient: { value: "Patient/pat-pos", typedMod: { type: "Patient", id: "pat-pos" }, refIdentifier: "urn:cap:refid|ref-basic-subj" },
        subject: { value: "Patient/pat-pos", typedMod: { type: "Patient", id: "pat-pos" }, refIdentifier: "urn:cap:refid|ref-basic-subj" },
        "collection-home": { value: "Composition/comp-pos", typedMod: { type: "Composition", id: "comp-pos" } },
        "collection-questionnaire": { value: "https://example.org/Questionnaire/cap/intake|2.1.0" },
        "tracker-workflow": { value: "Basic/basic-neg", typedMod: { type: "Basic", id: "basic-neg" } },
        "related-space": { value: "Group/grp-pos", typedMod: { type: "Group", id: "grp-pos" } },
        "tracker-field-set": { value: "Basic/basic-neg", typedMod: { type: "Basic", id: "basic-neg" } },
        "meeting-kind": { value: "wgm" },
        "meeting-date": { value: "2025-06", dateEq: "eq2025-06", dateGtMiss: "gt2025-07-01" },
      }
    ),
    Communication: withHidden(
      {
        resourceType: "Communication",
        id: "comm-pos",
        identifier: [makeId("pos", "comm")],
        instantiatesUri: ["https://example.org/protocols/review/v1"],
        basedOn: [makeRef("Task/task-pos", "ref-comm-based")],
        partOf: [makeRef("Task/task-pos", "ref-comm-part")],
        status: "completed",
        category: [makeCode("POS-CODE", "Positive Comm")],
        medium: [makeCode("POS-CODE", "Positive Medium")],
        subject: makeRef("Group/grp-pos", "ref-comm-subj"),
        about: [makeRef("Basic/basic-pos", "ref-comm-about")],
        sent: "2025-06-19T08:00:00Z",
        received: "2025-06-19T08:05:00Z",
        recipient: [makeRef("Practitioner/prac-pos", "ref-comm-rec")],
        sender: makeRef("Practitioner/prac-pos", "ref-comm-send"),
        payload: [{ contentString: "PayloadBeacon Communication" }],
      },
      {
        resourceType: "Communication",
        id: "comm-neg",
        status: "in-progress",
        payload: [{ contentString: "QuietNote Communication" }],
      },
      {
        about: { value: "Basic/basic-pos", typedMod: { type: "Basic", id: "basic-pos" }, refIdentifier: "urn:cap:refid|ref-comm-about" },
        "based-on": { value: "Task/task-pos", typedMod: { type: "Task", id: "task-pos" }, refIdentifier: "urn:cap:refid|ref-comm-based" },
        category: { value: `${capCs}|POS-CODE`, textPrefix: "positive" },
        identifier: { value: "urn:cap:id|comm-pos", ofType: `${idTypeSys}|MRN|comm-pos`, textPrefix: "medical" },
        "instantiates-uri": {
          value: "https://example.org/protocols/review/v1",
          uriBelow: "https://example.org/protocols/review",
          uriAbove: "https://example.org/protocols/review/v1/step",
        },
        medium: { value: `${capCs}|POS-CODE`, textPrefix: "positive" },
        "part-of": { value: "Task/task-pos", typedMod: { type: "Task", id: "task-pos" }, refIdentifier: "urn:cap:refid|ref-comm-part" },
        received: { value: "2025-06-19", dateEq: "eq2025-06-19T08:05:00Z", dateGtMiss: "gt2025-07-01" },
        recipient: { value: "Practitioner/prac-pos", typedMod: { type: "Practitioner", id: "prac-pos" }, refIdentifier: "urn:cap:refid|ref-comm-rec" },
        sender: { value: "Practitioner/prac-pos", typedMod: { type: "Practitioner", id: "prac-pos" }, refIdentifier: "urn:cap:refid|ref-comm-send" },
        sent: { value: "2025-06-19", dateEq: "eq2025-06-19T08:00:00Z", dateGtMiss: "gt2025-07-01" },
        status: { value: "completed", skipMissingTrue: true },
        subject: { value: "Group/grp-pos", typedMod: { type: "Group", id: "grp-pos" }, refIdentifier: "urn:cap:refid|ref-comm-subj" },
        "payload-text": { value: "PayloadBeacon", skipMissingTrue: true },
        _content: { value: "PayloadBeacon", skipMissingTrue: true },
      }
    ),
    Composition: withHidden(
      {
        resourceType: "Composition",
        id: "comp-pos",
        identifier: makeId("pos", "comp"),
        status: "final",
        type: makeCode("POS-CODE", "Positive DocType"),
        category: [makeCode("POS-CODE", "Positive Category")],
        subject: makeRef("Group/grp-pos", "ref-comp-subj"),
        date: "2025-06-21T09:00:00Z",
        author: [makeRef("Practitioner/prac-pos", "ref-comp-auth")],
        title: "Quarterly Architecture Review",
        confidentiality: "N",
        attester: [{ mode: "professional", party: makeRef("Practitioner/prac-pos", "ref-comp-att") }],
        relatesTo: [
          { code: "replaces", targetIdentifier: makeId("pos", "comp-rel") },
          { code: "appends", targetReference: makeRef("Composition/comp-neg", "ref-comp-rel") },
        ],
        event: [{ code: [makeCode("POS-CODE", "Positive Event")], period: { start: "2025-06-20T09:00:00Z", end: "2025-06-21T17:00:00Z" } }],
        section: [{ code: makeCode("POS-CODE", "Positive Section"), entry: [makeRef("Task/task-pos", "ref-comp-entry")] }],
        extension: [
          { url: TRACK_EVENT, valueReference: { reference: "Composition/comp-neg" } },
          { url: NS + "/StructureDefinition/structured-questionnaire", valueReference: { reference: "Questionnaire/q-pos" } },
          { url: EXT_PAGE.parent, valueReference: { reference: "Composition/comp-neg" } },
          { url: EXT_PAGE.fromTemplate, valueUri: "Composition/comp-neg/_history/1" },
          { url: EXT_PROP, extension: [{ url: "index", valueCoding: { system: propSys, code: "scheduled" } }] },
          { url: EXT.link, extension: [{ url: "target", valueReference: { reference: "Task/task-pos" } }] },
          { url: EXT_MENTION, valueReference: { reference: "Practitioner/prac-pos" } },
          {
            url: EXT_ACTION,
            extension: [
              { url: "owner", valueReference: { reference: "Practitioner/prac-pos" } },
              { url: "done", valueBoolean: true },
              { url: "index", valueCoding: { system: "https://stoke.exe.xyz/fhir/Practitioner/prac-pos", code: "true" } },
            ],
          },
        ],
      },
      {
        resourceType: "Composition",
        id: "comp-neg",
        status: "preliminary",
        type: makeCode("NEG-CODE", "Negative DocType"),
        date: "2024-02-01T09:00:00Z",
        author: [{ reference: "Practitioner/prac-neg" }],
        title: "Unrelated Memo",
      },
      {
        "track-event": { value: "Composition/comp-neg", typedMod: { type: "Composition", id: "comp-neg" } },
        "structured-questionnaire": { value: "Questionnaire/q-pos", typedMod: { type: "Questionnaire", id: "q-pos" } },
        attester: { value: "Practitioner/prac-pos", typedMod: { type: "Practitioner", id: "prac-pos" }, refIdentifier: "urn:cap:refid|ref-comp-att" },
        author: { value: "Practitioner/prac-pos", typedMod: { type: "Practitioner", id: "prac-pos" }, refIdentifier: "urn:cap:refid|ref-comp-auth", skipMissingTrue: true },
        category: { value: `${capCs}|POS-CODE`, textPrefix: "positive" },
        confidentiality: { value: "N" },
        context: { value: `${capCs}|POS-CODE`, textPrefix: "positive" },
        date: { value: "2025-06-21", dateEq: "eq2025-06-21T09:00:00Z", dateGtMiss: "gt2025-07-01", skipMissingTrue: true },
        entry: { value: "Task/task-pos", typedMod: { type: "Task", id: "task-pos" }, refIdentifier: "urn:cap:refid|ref-comp-entry" },
        identifier: { value: "urn:cap:id|comp-pos", ofType: `${idTypeSys}|MRN|comp-pos`, textPrefix: "medical" },
        period: { value: "2025-06", dateEq: "eq2025-06", dateGtMiss: "gt2025-07-01" },
        "related-id": { value: "urn:cap:id|comp-rel-pos", ofType: `${idTypeSys}|MRN|comp-rel-pos`, textPrefix: "medical" },
        "related-ref": { value: "Composition/comp-neg", typedMod: { type: "Composition", id: "comp-neg" }, refIdentifier: "urn:cap:refid|ref-comp-rel" },
        section: { value: `${capCs}|POS-CODE`, textPrefix: "positive" },
        status: { value: "final", skipMissingTrue: true },
        subject: { value: "Group/grp-pos", typedMod: { type: "Group", id: "grp-pos" }, refIdentifier: "urn:cap:refid|ref-comp-subj" },
        title: { value: "Quarterly Architecture", contains: "Architecture", exactWrongCase: "quarterly architecture review", skipMissingTrue: true },
        type: { value: `${capCs}|POS-CODE`, textPrefix: "positive", skipMissingTrue: true },
        "parent-page": { value: "Composition/comp-neg", typedMod: { type: "Composition", id: "comp-neg" } },
        "from-template": { value: "Composition/comp-neg/_history/1", uriBelow: "Composition/comp-neg/_history/", uriAbove: "Composition/comp-neg/_history/1/sub" },
        property: { value: `${propSys}|scheduled` },
        "link-target": { value: "Task/task-pos", typedMod: { type: "Task", id: "task-pos" } },
        involves: { value: "Practitioner/prac-pos", typedMod: { type: "Practitioner", id: "prac-pos" }, skipMissingTrue: true },
        mentioned: { value: "Practitioner/prac-pos", typedMod: { type: "Practitioner", id: "prac-pos" } },
        "action-owner": { value: "Practitioner/prac-pos", typedMod: { type: "Practitioner", id: "prac-pos" } },
        "action-done": { value: "true" },
        "action-owner-done": { value: "https://stoke.exe.xyz/fhir/Practitioner/prac-pos|true" },
        "action-owner-state": { value: "Practitioner/prac-pos$true", skipMissingTrue: true },
      }
    ),
    Device: withHidden(
      {
        resourceType: "Device",
        id: "dev-pos",
        identifier: [makeId("pos", "dev")],
        status: "active",
        deviceName: [{ name: "Pulsar Monitor X1", type: "user-friendly-name" }],
        type: makeCode("POS-CODE", "Positive Device"),
        owner: makeRef("Organization/org-pos", "ref-dev-org"),
      },
      {
        resourceType: "Device",
        id: "dev-neg",
        status: "inactive",
      },
      {
        "device-name": { value: "Pulsar", contains: "Monitor", exactWrongCase: "pulsar monitor x1" },
        identifier: { value: "urn:cap:id|dev-pos", ofType: `${idTypeSys}|MRN|dev-pos`, textPrefix: "medical" },
        organization: { value: "Organization/org-pos", typedMod: { type: "Organization", id: "org-pos" }, refIdentifier: "urn:cap:refid|ref-dev-org" },
        status: { value: "active", skipMissingTrue: true },
        type: { value: `${capCs}|POS-CODE`, textPrefix: "positive" },
      }
    ),
    DocumentReference: withHidden(
      {
        resourceType: "DocumentReference",
        id: "doc-pos",
        identifier: [makeId("pos", "doc")],
        status: "current",
        type: makeCode("POS-CODE", "Positive Report"),
        category: [makeCode("POS-CODE", "Positive Cat")],
        subject: makeRef("Group/grp-pos", "ref-doc-subj"),
        date: "2025-06-22T14:00:00Z",
        author: [makeRef("Practitioner/prac-pos", "ref-doc-auth")],
        relatesTo: [{ code: "replaces", target: makeRef("DocumentReference/doc-neg", "ref-doc-relto") }],
        description: "Clinical Attachment Summary",
        securityLabel: [makeCode("POS-CODE", "Positive Security")],
        content: [
          {
            attachment: { contentType: "application/pdf", url: "https://files.example.org/docs/2025/report.pdf" },
            format: { system: capCs, code: "POS-CODE", display: "Positive Format" },
          },
        ],
        context: {
          period: { start: "2025-06-21T08:00:00Z", end: "2025-06-22T18:00:00Z" },
          related: [makeRef("Task/task-pos", "ref-doc-rel")],
        },
      },
      {
        resourceType: "DocumentReference",
        id: "doc-neg",
        status: "superseded",
        content: [{ attachment: { contentType: "text/plain", url: "https://files.example.org/other/notes.txt" } }],
      },
      {
        author: { value: "Practitioner/prac-pos", typedMod: { type: "Practitioner", id: "prac-pos" }, refIdentifier: "urn:cap:refid|ref-doc-auth" },
        category: { value: `${capCs}|POS-CODE`, textPrefix: "positive" },
        contenttype: { value: "application/pdf", skipMissingTrue: true },
        date: { value: "2025-06-22", dateEq: "eq2025-06-22T14:00:00Z", dateGtMiss: "gt2025-07-01" },
        description: { value: "Clinical Attachment", contains: "Attachment", exactWrongCase: "clinical attachment summary" },
        format: { value: `${capCs}|POS-CODE`, textPrefix: "positive" },
        identifier: { value: "urn:cap:id|doc-pos", ofType: `${idTypeSys}|MRN|doc-pos`, textPrefix: "medical" },
        location: {
          value: "https://files.example.org/docs/2025/report.pdf",
          uriBelow: "https://files.example.org/docs/2025",
          uriAbove: "https://files.example.org/docs/2025/report.pdf/v2",
          skipMissingTrue: true,
        },
        period: { value: "2025-06", dateEq: "eq2025-06", dateGtMiss: "gt2025-07-01" },
        related: { value: "Task/task-pos", typedMod: { type: "Task", id: "task-pos" }, refIdentifier: "urn:cap:refid|ref-doc-rel" },
        relation: { value: "replaces" },
        relatesto: { value: "DocumentReference/doc-neg", typedMod: { type: "DocumentReference", id: "doc-neg" }, refIdentifier: "urn:cap:refid|ref-doc-relto" },
        "security-label": { value: `${capCs}|POS-CODE`, textPrefix: "positive" },
        status: { value: "current", skipMissingTrue: true },
        subject: { value: "Group/grp-pos", typedMod: { type: "Group", id: "grp-pos" }, refIdentifier: "urn:cap:refid|ref-doc-subj" },
        type: { value: `${capCs}|POS-CODE`, textPrefix: "positive" },
      }
    ),
    Group: withHidden(
      {
        resourceType: "Group",
        id: "grp-pos",
        identifier: [makeId("pos", "grp")],
        type: "practitioner",
        actual: true,
        characteristic: [{code: makeCode("CHAR", "Positive characteristic"), valueBoolean: true, exclude: false}],
        code: makeCode("POS-CODE", "Positive Group"),
        member: [{ entity: makeRef("Practitioner/prac-pos", "ref-grp-mem") }],
        extension: [
          { url: EXT.spaceTracker, valueReference: { reference: "Basic/basic-pos" } },
          { url: COMMUNITY.homeUnit, valueReference: { reference: "Organization/org-pos" } },
        ],
      },
      {
        resourceType: "Group",
        id: "grp-neg",
        type: "device",
        actual: false,
      },
      {
        actual: { value: "true", skipMissingTrue: true },
        characteristic: { value: `${capCs}|CHAR`, textPrefix: "positive" },
        value: { value: "true" },
        "characteristic-value": { value: `${capCs}|CHAR$true` },
        code: { value: `${capCs}|POS-CODE`, textPrefix: "positive" },
        identifier: { value: "urn:cap:id|grp-pos", ofType: `${idTypeSys}|MRN|grp-pos`, textPrefix: "medical" },
        "home-unit": { value: "Organization/org-pos", typedMod: { type: "Organization", id: "org-pos" } },
        member: { value: "Practitioner/prac-pos", typedMod: { type: "Practitioner", id: "prac-pos" }, refIdentifier: "urn:cap:refid|ref-grp-mem" },
        type: { value: "practitioner", skipMissingTrue: true },
        tracker: { value: "Basic/basic-pos", typedMod: { type: "Basic", id: "basic-pos" } },
      }
    ),
    Library: withHidden(
      {
        resourceType: "Library",
        id: "lib-pos",
        url: "https://example.org/Library/cap/alpha",
        identifier: [makeId("pos", "lib")],
        version: "1.2.0",
        name: "AlphaLibrary",
        title: "Alpha Clinical Rules",
        status: "active",
        type: makeCode("POS-CODE", "Logic Library"),
        date: "2025-06-23",
        topic: [makeCode("POS-CODE", "Positive Topic")],
        relatedArtifact: [{ type: "depends-on", resource: "https://example.org/Library/dep/core|3.1" }],
      },
      {
        resourceType: "Library",
        id: "lib-neg",
        status: "draft",
        type: makeCode("NEG-CODE", "Asset Library"),
      },
      {
        date: { value: "2025-06-23", dateEq: "eq2025-06-23", dateGtMiss: "gt2025-07-01" },
        "depends-on": { value: "https://example.org/Library/dep/core|3.1", uriBelow: "https://example.org/Library/dep/core|3" },
        identifier: { value: "urn:cap:id|lib-pos", ofType: `${idTypeSys}|MRN|lib-pos`, textPrefix: "medical" },
        name: { value: "AlphaLib", contains: "Lib", exactWrongCase: "alphalibrary" },
        status: { value: "active", skipMissingTrue: true },
        title: { value: "Alpha Clinical", contains: "Clinical", exactWrongCase: "alpha clinical rules" },
        topic: { value: `${capCs}|POS-CODE`, textPrefix: "positive" },
        type: { value: `${capCs}|POS-CODE`, textPrefix: "logic", skipMissingTrue: true },
        url: {
          value: "https://example.org/Library/cap/alpha|1.2.0",
          uriBelow: "https://example.org/Library/cap/alpha|1.2",
          uriAbove: "https://example.org/Library/cap/alpha/sub",
        },
        version: { value: "1.2.0" },
      }
    ),
    List: withHidden(
      {
        resourceType: "List",
        id: "list-pos",
        identifier: [makeId("pos", "list")],
        status: "current",
        mode: "working",
        title: "Active Worklist",
        code: makeCode("POS-CODE", "Positive List"),
        subject: makeRef("Group/grp-pos", "ref-list-subj"),
        date: "2025-06-24T11:00:00Z",
        source: makeRef("Practitioner/prac-pos", "ref-list-src"),
        note: [{ text: "Escalated ballot triage list note" }],
        entry: [{ item: makeRef("Task/task-pos", "ref-list-item") }],
        emptyReason: makeCode("POS-CODE", "Positive EmptyReason"),
      },
      {
        resourceType: "List",
        id: "list-neg",
        status: "retired",
        mode: "working",
      },
      {
        code: { value: `${capCs}|POS-CODE`, textPrefix: "positive" },
        date: { value: "2025-06-24", dateEq: "eq2025-06-24T11:00:00Z", dateGtMiss: "gt2025-07-01" },
        "empty-reason": { value: `${capCs}|POS-CODE`, textPrefix: "positive" },
        identifier: { value: "urn:cap:id|list-pos", ofType: `${idTypeSys}|MRN|list-pos`, textPrefix: "medical" },
        item: { value: "Task/task-pos", typedMod: { type: "Task", id: "task-pos" }, refIdentifier: "urn:cap:refid|ref-list-item" },
        notes: { value: "Escalated", contains: "triage", exactWrongCase: "escalated ballot triage list note" },
        source: { value: "Practitioner/prac-pos", typedMod: { type: "Practitioner", id: "prac-pos" }, refIdentifier: "urn:cap:refid|ref-list-src" },
        status: { value: "current", skipMissingTrue: true },
        subject: { value: "Group/grp-pos", typedMod: { type: "Group", id: "grp-pos" }, refIdentifier: "urn:cap:refid|ref-list-subj" },
        title: { value: "Active Work", contains: "Work", exactWrongCase: "active worklist" },
      }
    ),
    Location: withHidden(
      {
        resourceType: "Location",
        id: "loc-pos",
        identifier: [makeId("pos", "loc")],
        status: "active",
        name: "Grand Ballroom",
        type: [makeCode("POS-CODE", "Positive LocType")],
        address: { city: "Pittsburgh" },
        position: { longitude: -80.005, latitude: 40.441 },
        managingOrganization: makeRef("Organization/org-pos", "ref-loc-org"),
        partOf: makeRef("Location/loc-neg", "ref-loc-parent"),
      },
      {
        resourceType: "Location",
        id: "loc-neg",
      },
      {
        "address-city": { value: "Pitts", contains: "burgh", exactWrongCase: "pittsburgh" },
        identifier: { value: "urn:cap:id|loc-pos", ofType: `${idTypeSys}|MRN|loc-pos`, textPrefix: "medical" },
        name: { value: "Grand", contains: "Ballroom", exactWrongCase: "grand ballroom" },
        near: { value: "40.441|-80.005|5|km" },
        organization: { value: "Organization/org-pos", typedMod: { type: "Organization", id: "org-pos" }, refIdentifier: "urn:cap:refid|ref-loc-org" },
        partof: { value: "Location/loc-neg", typedMod: { type: "Location", id: "loc-neg" }, refIdentifier: "urn:cap:refid|ref-loc-parent" },
        status: { value: "active" },
        type: { value: `${capCs}|POS-CODE`, textPrefix: "positive" },
      }
    ),
    MeasureReport: withHidden(
      {
        resourceType: "MeasureReport",
        id: "mr-pos",
        identifier: [makeId("pos", "mr")],
        status: "complete",
        type: "individual",
        measure: "https://example.org/Measure/cap|2.0",
        subject: makeRef("Group/grp-pos", "ref-mr-subj"),
        date: "2025-06-25",
        reporter: makeRef("Practitioner/prac-pos", "ref-mr-rep"),
        period: { start: "2025-06-01", end: "2025-06-30" },
        evaluatedResource: [makeRef("Task/task-pos", "ref-mr-eval")],
      },
      {
        resourceType: "MeasureReport",
        id: "mr-neg",
        status: "pending",
        type: "individual",
        measure: "https://example.org/Measure/other|1.0",
        period: { start: "2024-01-01", end: "2024-01-31" },
      },
      {
        date: { value: "2025-06-25", dateEq: "eq2025-06-25", dateGtMiss: "gt2025-07-01" },
        "evaluated-resource": { value: "Task/task-pos", typedMod: { type: "Task", id: "task-pos" }, refIdentifier: "urn:cap:refid|ref-mr-eval" },
        identifier: { value: "urn:cap:id|mr-pos", ofType: `${idTypeSys}|MRN|mr-pos`, textPrefix: "medical" },
        measure: { value: "https://example.org/Measure/cap|2.0", uriBelow: "https://example.org/Measure/cap|2", skipMissingTrue: true },
        period: { value: "2025-06", dateEq: "eq2025-06", dateGtMiss: "gt2025-07-01", skipMissingTrue: true },
        reporter: { value: "Practitioner/prac-pos", typedMod: { type: "Practitioner", id: "prac-pos" }, refIdentifier: "urn:cap:refid|ref-mr-rep" },
        status: { value: "complete", skipMissingTrue: true },
        subject: { value: "Group/grp-pos", typedMod: { type: "Group", id: "grp-pos" }, refIdentifier: "urn:cap:refid|ref-mr-subj" },
      }
    ),
    Media: withHidden(
      {
        resourceType: "Media",
        id: "media-pos",
        identifier: [makeId("pos", "media")],
        partOf: [makeRef("Basic/basic-pos", "ref-media-part")],
        status: "completed",
        type: makeCode("POS-CODE", "Positive MediaType"),
        modality: makeCode("POS-CODE", "Positive Modality"),
        subject: makeRef("Patient/pat-pos", "ref-media-subj"),
        createdDateTime: "2025-06-22T12:00:00Z",
        operator: makeRef("Practitioner/prac-pos", "ref-media-op"),
        content: { contentType: "image/png", url: "https://example.org/media/cap-pos.png" },
      },
      {
        resourceType: "Media",
        id: "media-neg",
        status: "preparation",
        content: { contentType: "image/png", url: "https://example.org/media/cap-neg.png" },
      },
      {
        created: { value: "2025-06-22", dateEq: "eq2025-06-22T12:00:00Z", dateGtMiss: "gt2025-07-01" },
        identifier: { value: "urn:cap:id|media-pos", ofType: `${idTypeSys}|MRN|media-pos`, textPrefix: "medical" },
        modality: { value: `${capCs}|POS-CODE`, textPrefix: "positive" },
        operator: { value: "Practitioner/prac-pos", typedMod: { type: "Practitioner", id: "prac-pos" }, refIdentifier: "urn:cap:refid|ref-media-op" },
        "part-of": { value: "Basic/basic-pos", typedMod: { type: "Basic", id: "basic-pos" }, refIdentifier: "urn:cap:refid|ref-media-part" },
        status: { value: "completed", skipMissingTrue: true },
        subject: { value: "Patient/pat-pos", typedMod: { type: "Patient", id: "pat-pos" }, refIdentifier: "urn:cap:refid|ref-media-subj" },
        type: { value: `${capCs}|POS-CODE`, textPrefix: "positive" },
      }
    ),
    Organization: withHidden(
      {
        resourceType: "Organization",
        id: "org-pos",
        identifier: [makeId("pos", "org")],
        active: true,
        type: [makeCode("POS-CODE", "Positive OrgType")],
        name: "Northwind Health Institute",
        partOf: makeRef("Organization/org-neg", "ref-org-parent"),
      },
      {
        resourceType: "Organization",
        id: "org-neg",
        active: false,
        name: "Southside Clinic",
      },
      {
        active: { value: "true", skipMissingTrue: true },
        identifier: { value: "urn:cap:id|org-pos", ofType: `${idTypeSys}|MRN|org-pos`, textPrefix: "medical" },
        name: { value: "Northwind Health", contains: "Health", exactWrongCase: "northwind health institute", skipMissingTrue: true },
        partof: { value: "Organization/org-neg", typedMod: { type: "Organization", id: "org-neg" }, refIdentifier: "urn:cap:refid|ref-org-parent" },
        type: { value: `${capCs}|POS-CODE`, textPrefix: "positive" },
      }
    ),
    OrganizationAffiliation: withHidden(
      {
        resourceType: "OrganizationAffiliation",
        id: "oa-pos",
        active: true,
        period: { start: "2025-06-01", end: "2025-06-30" },
        organization: makeRef("Organization/org-neg", "ref-oa-prim"),
        participatingOrganization: makeRef("Organization/org-pos", "ref-oa-part"),
        code: [makeCode("POS-CODE", "Positive Role")],
        extension: [
          { url: MEETING_EXT.meeting, valueReference: { reference: "Basic/basic-pos" } },
        ],
      },
      {
        resourceType: "OrganizationAffiliation",
        id: "oa-neg",
        active: false,
      },
      {
        active: { value: "true", skipMissingTrue: true },
        date: { value: "2025-06", dateEq: "eq2025-06", dateGtMiss: "gt2025-07-01" },
        meeting: { value: "Basic/basic-pos", typedMod: { type: "Basic", id: "basic-pos" } },
        "participating-organization": { value: "Organization/org-pos", typedMod: { type: "Organization", id: "org-pos" }, refIdentifier: "urn:cap:refid|ref-oa-part" },
        "primary-organization": { value: "Organization/org-neg", typedMod: { type: "Organization", id: "org-neg" }, refIdentifier: "urn:cap:refid|ref-oa-prim" },
        role: { value: `${capCs}|POS-CODE`, textPrefix: "positive" },
      }
    ),
    Practitioner: withHidden(
      {
        resourceType: "Practitioner",
        id: "prac-pos",
        identifier: [makeId("pos", "prac")],
        active: true,
        name: [{ text: "Dr. Clara Nightingale", family: "Nightingale", given: ["Clara"] }],
      },
      {
        resourceType: "Practitioner",
        id: "prac-neg",
        active: false,
        name: [{ text: "Dr. John Smith", family: "Smith", given: ["John"] }],
      },
      {
        active: { value: "true", skipMissingTrue: true },
        family: { value: "Nighting", contains: "ting", exactWrongCase: "nightingale", skipMissingTrue: true },
        given: { value: "Clar", contains: "lar", exactWrongCase: "clara", skipMissingTrue: true },
        identifier: { value: "urn:cap:id|prac-pos", ofType: `${idTypeSys}|MRN|prac-pos`, textPrefix: "medical" },
        name: { value: "Dr. Clara", contains: "Nightingale", exactWrongCase: "dr. clara nightingale", skipMissingTrue: true },
      }
    ),
    PractitionerRole: withHidden(
      {
        resourceType: "PractitionerRole",
        id: "pr-pos",
        active: true,
        period: { start: "2025-06-01", end: "2025-06-30" },
        practitioner: makeRef("Practitioner/prac-pos", "ref-pr-prac"),
        organization: makeRef("Organization/org-pos", "ref-pr-org"),
        code: [makeCode("POS-CODE", "Positive Role")],
      },
      {
        resourceType: "PractitionerRole",
        id: "pr-neg",
        active: false,
      },
      {
        active: { value: "true", skipMissingTrue: true },
        date: { value: "2025-06", dateEq: "eq2025-06", dateGtMiss: "gt2025-07-01" },
        organization: { value: "Organization/org-pos", typedMod: { type: "Organization", id: "org-pos" }, refIdentifier: "urn:cap:refid|ref-pr-org" },
        practitioner: { value: "Practitioner/prac-pos", typedMod: { type: "Practitioner", id: "prac-pos" }, refIdentifier: "urn:cap:refid|ref-pr-prac" },
        role: { value: `${capCs}|POS-CODE`, textPrefix: "positive" },
      }
    ),
    Provenance: withHidden(
      {
        resourceType: "Provenance",
        id: "prov-pos",
        target: [makeRef("Task/task-pos", "ref-prov-tgt")],
        occurredDateTime: "2025-06-26T14:00:00Z",
        recorded: "2025-06-26T15:30:00Z",
        location: makeRef("Location/loc-pos", "ref-prov-loc"),
        agent: [
          {
            type: makeCode("POS-CODE", "Positive AgentType"),
            role: [makeCode("POS-CODE", "Positive AgentRole")],
            who: makeRef("Practitioner/prac-pos", "ref-prov-who"),
          },
        ],
        entity: [{ role: "source", what: makeRef("DocumentReference/doc-pos", "ref-prov-ent") }],
        signature: [
          {
            type: [{ system: capCs, code: "POS-CODE", display: "Positive Signature" }],
            when: "2025-06-26T15:30:00Z",
            who: makeRef("Practitioner/prac-pos"),
          },
        ],
      },
      {
        resourceType: "Provenance",
        id: "prov-neg",
        target: [{ reference: "Task/task-neg" }],
        recorded: "2024-01-10T00:00:00Z",
        agent: [{ who: { reference: "Practitioner/prac-neg" } }],
      },
      {
        agent: { value: "Practitioner/prac-pos", typedMod: { type: "Practitioner", id: "prac-pos" }, refIdentifier: "urn:cap:refid|ref-prov-who", skipMissingTrue: true },
        "agent-role": { value: `${capCs}|POS-CODE`, textPrefix: "positive" },
        "agent-type": { value: `${capCs}|POS-CODE`, textPrefix: "positive" },
        entity: { value: "DocumentReference/doc-pos", typedMod: { type: "DocumentReference", id: "doc-pos" }, refIdentifier: "urn:cap:refid|ref-prov-ent" },
        location: { value: "Location/loc-pos", typedMod: { type: "Location", id: "loc-pos" }, refIdentifier: "urn:cap:refid|ref-prov-loc" },
        recorded: { value: "2025-06-26", dateEq: "eq2025-06-26T15:30:00Z", dateGtMiss: "gt2025-07-01", skipMissingTrue: true },
        "signature-type": { value: `${capCs}|POS-CODE`, textPrefix: "positive" },
        target: { value: "Task/task-pos", typedMod: { type: "Task", id: "task-pos" }, refIdentifier: "urn:cap:refid|ref-prov-tgt", skipMissingTrue: true },
        when: { value: "2025-06-26", dateEq: "eq2025-06-26T14:00:00Z", dateGtMiss: "gt2025-07-01" },
      }
    ),
    Questionnaire: withHidden(
      {
        resourceType: "Questionnaire",
        id: "q-pos",
        url: "https://example.org/Questionnaire/cap/intake",
        identifier: [makeId("pos", "q")],
        version: "2.1.0",
        name: "IntakeForm",
        title: "Patient Intake Survey",
        status: "active",
        date: "2025-06-27",
        publisher: "HL7 International",
        description: "Standardized outpatient intake questionnaire",
        effectivePeriod: { start: "2025-06-01", end: "2025-06-30" },
        useContext: [{ code: { system: "http://terminology.hl7.org/CodeSystem/usage-context-type", code: "workflow" }, valueReference: { reference: "Group/grp-pos" } }],
        extension: [
          { url: MEETING_EXT.meeting, valueReference: { reference: "Basic/basic-pos" } },
          { url: MEETING_EXT.pollSubject, valueReference: { reference: "Appointment/appt-pos" } },
        ],
        item: [{ linkId: "q1", type: "string", code: [{ system: capCs, code: "POS-CODE", display: "Positive Item" }] }],
      },
      {
        resourceType: "Questionnaire",
        id: "q-neg",
        status: "draft",
      },
      {
        code: { value: `${capCs}|POS-CODE`, textPrefix: "positive" },
        date: { value: "2025-06-27", dateEq: "eq2025-06-27", dateGtMiss: "gt2025-07-01" },
        description: { value: "Standardized", contains: "outpatient", exactWrongCase: "standardized outpatient intake questionnaire" },
        effective: { value: "2025-06", dateEq: "eq2025-06", dateGtMiss: "gt2025-07-01" },
        identifier: { value: "urn:cap:id|q-pos", ofType: `${idTypeSys}|MRN|q-pos`, textPrefix: "medical" },
        meeting: { value: "Basic/basic-pos", typedMod: { type: "Basic", id: "basic-pos" } },
        name: { value: "IntakeFo", contains: "Form", exactWrongCase: "intakeform" },
        "poll-subject": { value: "Appointment/appt-pos", typedMod: { type: "Appointment", id: "appt-pos" } },
        publisher: { value: "HL7", contains: "International", exactWrongCase: "hl7 international" },
        space: { value: "Group/grp-pos", typedMod: { type: "Group", id: "grp-pos" } },
        status: { value: "active", skipMissingTrue: true },
        title: { value: "Patient Intake", contains: "Intake", exactWrongCase: "patient intake survey" },
        url: {
          value: "https://example.org/Questionnaire/cap/intake|2.1.0",
          uriBelow: "https://example.org/Questionnaire/cap/intake|2.1",
          uriAbove: "https://example.org/Questionnaire/cap/intake/sub",
        },
        version: { value: "2.1.0" },
      }
    ),
    QuestionnaireResponse: withHidden(
      {
        resourceType: "QuestionnaireResponse",
        id: "qr-pos",
        identifier: makeId("pos", "qr"),
        basedOn: [makeRef("ServiceRequest/sr-pos", "ref-qr-based")],
        partOf: [makeRef("Observation/obs-pos", "ref-qr-part")],
        questionnaire: "https://example.org/Questionnaire/cap/intake|2.1.0",
        status: "completed",
        subject: makeRef("Task/task-pos", "ref-qr-subj"),
        authored: "2025-06-28T16:00:00Z",
        author: makeRef("Practitioner/prac-pos", "ref-qr-auth"),
        source: makeRef("Practitioner/prac-pos", "ref-qr-src"),
        item: [
          {
            linkId: "subject-item",
            extension: [{ url: "http://hl7.org/fhir/StructureDefinition/questionnaireresponse-isSubject", valueBoolean: true }],
            answer: [{ valueReference: makeRef("Patient/pat-pos", "ref-qr-itemsubj") }],
          },
        ],
        extension: [
          { url: EXT.transitionRecord, extension: [{ url: "code", valueCode: "approve-change" }] },
          { url: collectionReferenceUrl, valueReference: { reference: "Basic/basic-pos" } },
        ],
      },
      {
        resourceType: "QuestionnaireResponse",
        id: "qr-neg",
        status: "in-progress",
      },
      {
        author: { value: "Practitioner/prac-pos", typedMod: { type: "Practitioner", id: "prac-pos" }, refIdentifier: "urn:cap:refid|ref-qr-auth" },
        authored: { value: "2025-06-28", dateEq: "eq2025-06-28T16:00:00Z", dateGtMiss: "gt2025-07-01" },
        "based-on": { value: "ServiceRequest/sr-pos", typedMod: { type: "ServiceRequest", id: "sr-pos" }, refIdentifier: "urn:cap:refid|ref-qr-based" },
        identifier: { value: "urn:cap:id|qr-pos", ofType: `${idTypeSys}|MRN|qr-pos`, textPrefix: "medical" },
        "item-subject": { value: "Patient/pat-pos", typedMod: { type: "Patient", id: "pat-pos" }, refIdentifier: "urn:cap:refid|ref-qr-itemsubj" },
        "part-of": { value: "Observation/obs-pos", typedMod: { type: "Observation", id: "obs-pos" }, refIdentifier: "urn:cap:refid|ref-qr-part" },
        questionnaire: { value: "https://example.org/Questionnaire/cap/intake|2.1.0", uriBelow: "https://example.org/Questionnaire/cap/intake|2.1" },
        source: { value: "Practitioner/prac-pos", typedMod: { type: "Practitioner", id: "prac-pos" }, refIdentifier: "urn:cap:refid|ref-qr-src" },
        status: { value: "completed", skipMissingTrue: true },
        subject: { value: "Task/task-pos", typedMod: { type: "Task", id: "task-pos" }, refIdentifier: "urn:cap:refid|ref-qr-subj" },
        collection: { value: "Basic/basic-pos", typedMod: { type: "Basic", id: "basic-pos" } },
        transition: { value: "approve-change" },
      }
    ),
    Subscription: withHidden(
      {
        resourceType: "Subscription",
        id: "sub-pos",
        status: "active",
        contact: [{ system: "email", value: "ops-alerts@example.org", use: "work" }],
        reason: "Monitor positive tasks",
        criteria: "Task?status=requested",
        channel: { type: "rest-hook", endpoint: "https://hooks.example.org/notify/v1", payload: "application/fhir+json" },
      },
      {
        resourceType: "Subscription",
        id: "sub-neg",
        status: "off",
        reason: "Disabled hook",
        criteria: "Group?actual=false",
        channel: { type: "email" },
      },
      {
        contact: { value: "ops-alerts@example.org" },
        criteria: { value: "Task?status", contains: "status=requested", exactWrongCase: "task?status=requested", skipMissingTrue: true },
        payload: { value: "application/fhir+json" },
        status: { value: "active", skipMissingTrue: true },
        type: { value: "rest-hook", skipMissingTrue: true },
        url: {
          value: "https://hooks.example.org/notify/v1",
          uriBelow: "https://hooks.example.org/notify",
          uriAbove: "https://hooks.example.org/notify/v1/events",
        },
      }
    ),
    Task: withHidden(
      {
        resourceType: "Task",
        id: "task-pos",
        identifier: [makeId("pos", "task")],
        basedOn: [makeRef("Basic/basic-pos", "ref-t-based")],
        groupIdentifier: makeId("pos", "tgrp"),
        partOf: [makeRef("Task/task-neg", "ref-t-part")],
        status: "in-progress",
        statusReason: makeCode("POS-CODE", "Positive Resolution"),
        businessStatus: makeCode("POS-CODE", "Positive Business"),
        intent: "proposal",
        priority: "stat",
        code: makeCode("POS-CODE", "Positive TaskCode"),
        description: "Zephyr Launch Checklist",
        focus: makeRef("Composition/comp-pos", "ref-t-focus"),
        for: makeRef("Patient/pat-pos", "ref-t-subj"),
        encounter: makeRef("Encounter/enc-pos", "ref-t-enc"),
        executionPeriod: { start: "2025-06-28T08:00:00Z", end: "2025-06-30T18:00:00Z" },
        authoredOn: "2025-06-29T10:00:00Z",
        lastModified: "2025-06-29T11:00:00Z",
        requester: makeRef("Practitioner/prac-pos", "ref-t-req"),
        performerType: [makeCode("POS-CODE", "Positive Performer")],
        owner: makeRef("Practitioner/prac-pos", "ref-t-own"),
        note: [{ text: "SpecialNoteToken inside task note" }],
        restriction: { period: { end: "2025-07-15" } },
        extension: [
          { url: EXT.sprint, valueReference: { reference: "Basic/basic-pos" } },
          { url: EXT.label, valueCoding: { system: capCs, code: "POS-CODE", display: "Positive Label" } },
          { url: COMMUNITY.responsibleUnit, valueReference: { reference: "Organization/org-pos" } },
          { url: EXT.issueTracker, valueReference: { reference: "Basic/basic-pos" } },
          { url: EXT.issueSpace, valueReference: { reference: "Group/grp-pos" } },
          { url: EXT.issueField, extension: [{ url: "index", valueCoding: { system: wgSys, code: "fhir-infra" } }] },
          { url: EXT.link, extension: [{ url: "target", valueReference: { reference: "Composition/comp-pos" } }] },
          { url: EXT.rank, valueDecimal: 42 },
          { url: EXT.involved, valueReference: { reference: "Practitioner/prac-pos" } },
        ],
      },
      {
        resourceType: "Task",
        id: "task-neg",
        status: "draft",
        intent: "order",
        priority: "routine",
        description: "Backlog Placeholder",
        authoredOn: "2024-01-05T10:00:00Z",
        lastModified: "2024-01-05T11:00:00Z",
      },
      {
        "authored-on": { value: "2025-06-29", dateEq: "eq2025-06-29T10:00:00Z", dateGtMiss: "gt2025-07-01", skipMissingTrue: true },
        "based-on": { value: "Basic/basic-pos", typedMod: { type: "Basic", id: "basic-pos" }, refIdentifier: "urn:cap:refid|ref-t-based" },
        "business-status": { value: `${capCs}|POS-CODE`, textPrefix: "positive" },
        code: { value: `${capCs}|POS-CODE`, textPrefix: "positive" },
        due: { value: "2025-07-15", dateEq: "eq2025-07-15", dateGtMiss: "gt2025-08-01" },
        encounter: { value: "Encounter/enc-pos", typedMod: { type: "Encounter", id: "enc-pos" }, refIdentifier: "urn:cap:refid|ref-t-enc" },
        field: { value: `${wgSys}|fhir-infra` },
        focus: { value: "Composition/comp-pos", typedMod: { type: "Composition", id: "comp-pos" }, refIdentifier: "urn:cap:refid|ref-t-focus" },
        "group-identifier": { value: "urn:cap:id|tgrp-pos", ofType: `${idTypeSys}|MRN|tgrp-pos`, textPrefix: "medical" },
        identifier: { value: "urn:cap:id|task-pos", ofType: `${idTypeSys}|MRN|task-pos`, textPrefix: "medical" },
        intent: { value: "proposal", skipMissingTrue: true },
        involves: { value: "Practitioner/prac-pos", typedMod: { type: "Practitioner", id: "prac-pos" } },
        label: { value: `${capCs}|POS-CODE`, textPrefix: "positive" },
        "link-target": { value: "Composition/comp-pos", typedMod: { type: "Composition", id: "comp-pos" } },
        modified: { value: "2025-06-29", dateEq: "eq2025-06-29T11:00:00Z", dateGtMiss: "gt2025-07-01", skipMissingTrue: true },
        owner: { value: "Practitioner/prac-pos", typedMod: { type: "Practitioner", id: "prac-pos" }, refIdentifier: "urn:cap:refid|ref-t-own" },
        "part-of": { value: "Task/task-neg", typedMod: { type: "Task", id: "task-neg" }, refIdentifier: "urn:cap:refid|ref-t-part" },
        patient: { value: "Patient/pat-pos", typedMod: { type: "Patient", id: "pat-pos" }, refIdentifier: "urn:cap:refid|ref-t-subj" },
        performer: { value: `${capCs}|POS-CODE`, textPrefix: "positive" },
        period: { value: "2025-06", dateEq: "eq2025-06", dateGtMiss: "gt2025-07-05" },
        priority: { value: "stat", skipMissingTrue: true },
        "priority-order": { value: "1", numEq: "eq1", numGtMiss: "gt5", skipMissingTrue: true },
        rank: { value: "42", numEq: "eq42", numGtMiss: "gt50" },
        requester: { value: "Practitioner/prac-pos", typedMod: { type: "Practitioner", id: "prac-pos" }, refIdentifier: "urn:cap:refid|ref-t-req" },
        resolution: { value: `${capCs}|POS-CODE`, textPrefix: "positive" },
        space: { value: "Group/grp-pos", typedMod: { type: "Group", id: "grp-pos" } },
        "responsible-unit": { value: "Organization/org-pos", typedMod: { type: "Organization", id: "org-pos" } },
        sprint: { value: "Basic/basic-pos", typedMod: { type: "Basic", id: "basic-pos" } },
        status: { value: "in-progress", skipMissingTrue: true },
        "status-order": { value: "3", numEq: "eq3", numGtMiss: "gt4", skipMissingTrue: true },
        subject: { value: "Patient/pat-pos", typedMod: { type: "Patient", id: "pat-pos" }, refIdentifier: "urn:cap:refid|ref-t-subj" },
        summary: { value: "Zephyr Launch", contains: "Launch", exactWrongCase: "zephyr launch checklist", skipMissingTrue: true },
        text: { value: "SpecialNote", contains: "NoteToken", exactWrongCase: "specialnotetoken inside task note", skipMissingTrue: true },
        tracker: { value: "Basic/basic-pos", typedMod: { type: "Basic", id: "basic-pos" } },
        "issue-discovery": { value: "AlphaSignal Task", skipMissingTrue: true },
      }
    ),
  };

  // Supply required structure on common-only types. Fixtures pass through
  // the same wire validator and projection as all other seeds. The tested
  // values themselves always come from the explicit common cases above.
  const sample: Record<string, unknown> = {
    integer: 1, positiveInt: 1, boolean: true, id: "example", code: "example",
    uri: "urn:cap:sample", canonical: "urn:cap:sample", url: "https://example.org",
    string: "sample", markdown: "sample", date: "2024-02-03", dateTime: negUpdated, instant: negUpdated,
    Reference: { display: "sample" }, Coding: { code: "sample" }, CodeableConcept: { text: "sample" },
    Money: { value: 1 }, Quantity: { value: 1 }, Attachment: { title: "sample" }, Period: { start: negUpdated },
  };
  function required(type: string) {
    const obj: Record<string, unknown> = {};
    for (const [name, spec] of Object.entries(wire.shapes[type as keyof typeof wire.shapes])) {
      if (!spec.startsWith("!")) continue;
      const child = spec.replace(/^!\*?/, "").split("|")[0];
      const binding = wire.bindings[(type + "." + name) as keyof typeof wire.bindings];
      const value = binding ? wire.codes[binding as keyof typeof wire.codes][0] : sample[child] ?? required(child);
      obj[name.replace("[x]", child[0].toUpperCase() + child.slice(1))] = spec.startsWith("!*") ? [value] : value;
    }
    return obj;
  }

  for (const resourceType of wire.resources) {
    if (Object.hasOwn(fixtures, resourceType)) continue;
    const row = (kind: string) => ({ resourceType, id: "sample-" + kind, ...required(resourceType) });
    fixtures[resourceType] = withHidden(row("pos"), row("neg"), {});
  }
  type Inventory = ReturnType<typeof capability>["rest"][number]["resource"];
  let resources: Inventory;
  beforeAll(async () => {
    const response = await reader.engine.handle(new Request(base + "/metadata"), publicGrant);
    expect(response.status).toBe(200);
    resources = (await response.json() as ReturnType<typeof capability>).rest[0].resource;
    expect(resources.map(r => r.type).sort()).toEqual(Object.keys(fixtures).sort());
    await seed(reader.db, Object.values(fixtures).flatMap(f => [
      { scope: "public", resource: f.pos },
      { scope: "public", resource: f.neg },
      { scope: "private", resource: f.hid },
    ]));
  }, 15_000);

  test("search limits and list controls on populated resources", async () => {
    for (const method of ["GET", "POST"] as const) {
      expect(await reader.matchIds(publicGrant, "Task", "_list=list-pos", method)).toEqual(["task-pos"]);
      for (const query of ["_count=1001", "_count=-1", "_offset=-1", "status=" + Array(1001).fill("draft").join(",")]) {
        const res = await reader.req(publicGrant, method, "Task", query);
        expect(res.status, query).toBe(400);
        expect(res.body.resourceType).toBe("OperationOutcome");
      }
    }
  });

  for (const [type, { pos, neg, hid, params }] of Object.entries(fixtures)) {
    test(type + " advertised search and visibility", async () => {
      for (const projection of ["_summary=true", "_summary=text", "_summary=data", "_elements=id"]) {
        const single = await reader.req(publicGrant, "GET", type + "/" + pos.id, projection);
        expect(single.status, type + " " + projection).toBe(200);
        validateResource(single.body);
        const page = await reader.req(publicGrant, "POST", type, "_id=" + pos.id + "&" + projection);
        expect(page.status, type + " " + projection).toBe(200);
        expect(page.body.entry[0].resource).toEqual(single.body);
        expect(single.body.meta.tag.some((t: any) => t.code === "SUBSETTED")).toBeTrue();
      }
      const searches = resources.find(r => r.type === type)!.searchParam;
      expect(searches.map(p => p.name).sort()).toEqual(Object.keys(params).sort());
      for (const { name, type: kind } of searches) {
        const spec = params[name];
        const label = type + "." + name;
        const query = new URLSearchParams({ [name]: spec.value, _sort: "_id" }).toString();
        for (const method of ["GET", "POST"] as const) {
          const { status, body } = await reader.req(publicGrant, method, type, query);
          expect(status, label).toBe(200);
          expect(idsOf(body), label).toEqual([pos.id]);
          expect(body.total, label).toBe(1);
          const self = body.link.find((l: any) => l.relation === "self");
          expect(new URL(self.url, base).searchParams.get(name), label).toBe(spec.value);
          const bad = await reader.req(publicGrant, method, type, name + ":invalid-probe=probe");
          expect(bad.status, label).toBe(400);
          expect(bad.body.resourceType).toBe("OperationOutcome");
        }
        // IDs cannot repeat, so query the private ID directly in both grants.
        if (name === "_id") {
          expect(await reader.matchIds(publicGrant, type, "_id=" + hid.id)).toEqual([]);
          expect(await reader.matchIds(allGrant, type, "_id=" + hid.id)).toEqual([hid.id]);
        } else {
          expect(await reader.matchIds(allGrant, type, query), label).toEqual([hid.id, pos.id].sort());
        }
        for (const id of [pos.id, neg.id]) {
          const response = await reader.engine.handle(new Request(base + "/" + type + "/_search?" + query, {
            method: "POST", body: new URLSearchParams({ _id: id }),
          }), publicGrant);
          expect(response.status, label).toBe(200);
          const body = await response.json() as any;
          expect(idsOf(body), label).toEqual(id === pos.id ? [id] : []);
          const self = new URL(body.link.find((l: any) => l.relation === "self").url, base);
          expect(self.searchParams.getAll(name)).toContain(spec.value);
          expect(self.searchParams.getAll("_id")).toContain(id);
        }
        // Reuse the common modifier checks across resource types. Exercise
        // every type-specific modifier case in its own resource context.
        if (name.startsWith("_") && type !== "Patient") continue;
        if (["issue-discovery", "_text", "_filter", "_content", "payload-text"].includes(name) || kind === "composite") continue;
        const check = async (modifier: string, value: string | undefined, expected = [pos.id]) => {
          if (!value) return;
          const q = new URLSearchParams({ [name + modifier]: value, _sort: "_id" });
          expect(await reader.matchIds(publicGrant, type, q.toString()), label + modifier).toEqual(expected.sort());
        };
        const present = await reader.matchIds(publicGrant, type, name + ":missing=false&_sort=_id");
        expect(present, label).toContain(pos.id);
        expect(present, label).not.toContain(hid.id);
        await check(":missing", "true", spec.skipMissingTrue ? [] : [neg.id]);
        if (kind === "token" || kind === "reference") await check(":not", spec.value, [neg.id]);
        await check(":contains", spec.contains);
        await check(":exact", spec.exactWrongCase, []);
        await check(":text", spec.textPrefix);
        await check(":of-type", spec.ofType);
        await check(":identifier", spec.refIdentifier);
        if (spec.typedMod) await check(":" + spec.typedMod.type, spec.typedMod.id);
        await check(":below", spec.uriBelow);
        await check(":above", spec.uriAbove);
        await check("", spec.dateEq ?? spec.numEq);
        await check("", spec.dateGtMiss ?? spec.numGtMiss, []);
      }
    }, 15_000);
  }
});
