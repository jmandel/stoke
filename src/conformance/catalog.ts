import { NS } from "../model";
import { TOPICS, topicUrl } from "../live/topics";
import { FMG } from "../workflow/fmg";
import { BASIC, CONNECTATHON } from "../workflow/templates";
import { FHIR_FEEDBACK, HTA, PSS, UTG } from "../workflow/hl7";
import { definitions } from "./definitions";

// Deliberately no instance data. The publisher uses installed workflows and
// observed labels. Public reference downloads only include shipped templates.
const templates = [FHIR_FEEDBACK, PSS, UTG, HTA, BASIC, CONNECTATHON, FMG];
export function shipped() {
  return definitions(templates.map((t) => t.workflow));
}
const unique = (xs: string[]) => [...new Set(xs)];
function entry(resource: any) {
  const { resourceType: type, id } = resource;
  const path = type + "/" + id;
  const topic = type === "Basic" ? TOPICS.find((t) => "topic-" + t.code === id) : undefined;
  const canonical: string = topic ? topicUrl(topic.code) : resource.url;
  const kind: string = topic
    ? "Subscription topic"
    : type === "StructureDefinition"
    ? resource.type === "Extension"
      ? "Extension"
      : "Profile"
    : type;
  const title: string = topic?.title ?? (type==="OperationDefinition"?"$"+resource.code+" · "+resource.title:resource.title) ?? resource.base?.join(", ") + "?" + resource.code;
  const description: string = topic?.description ?? resource.description ?? "";
  const bases: string[] = unique(
    resource.base ?? resource.resource ??
      resource.context?.map((c: any) => c.expression.split(".")[0]) ??
      topic?.triggers.map((t) => t.resource) ??
      (kind === "Profile" ? [resource.type] : [])
  );
  const targets = unique(
    JSON.stringify(resource)
      .split(NS + "/")
      .slice(1)
      .map(
        (v) =>
          v.match(
            /^(?:StructureDefinition|SearchParameter|ValueSet|CodeSystem|Questionnaire|SubscriptionTopic)\/[\w.-]+/
          )?.[0] ?? ""
      )
      .filter(Boolean)
      .map((v) => NS + "/" + v)
  ).filter((url) => url !== canonical);
  return {
    path,
    kind,
    title,
    description,
    bases,
    canonical,
    targets,
    href: "/reference/" + path,
    json: "/reference/" + path + ".json",
  };
}
export function catalog(resources: any[] = shipped()) {
  const entries = resources.map(entry);
  const canonicals = new Map(entries.map((e) => [e.canonical, e]));
  const byPath = new Map(entries.map((e, i) => [e.path, resources[i]]));
  const bundle = {
    resourceType: "Bundle",
    type: "collection",
    entry: resources.map((resource) => ({ fullUrl: NS + "/" + resource.resourceType + "/" + resource.id, resource })),
  };
  // Include element paths, terminology codes and search expressions in the
  // browser search. Build this once without enlarging the agent index.
  const search = new Map(entries.map(e => [
    e.path, [e.kind, e.path, e.title, ...e.bases, JSON.stringify(byPath.get(e.path))].join(" ").toLowerCase()
  ]));
  return { entries, canonicals, byPath, bundle, search };
}
export type Catalog = ReturnType<typeof catalog>;
export type Entry = Catalog["entries"][number];

/** Structural and internal reference checks for Stoke artifacts. */
export function validate(c: Catalog) {
  const seen = new Set<string>();
  for (const e of c.entries) {
    const r = c.byPath.get(e.path);
    function check(ok: unknown, msg: string) {
      if (!ok) throw Error(e.path + ": " + msg);
    }
    check(e.canonical && e.title && /^[A-Za-z]+\/[A-Za-z0-9.-]{1,64}$/.test(e.path), "missing identity");
    check(!seen.has(e.path) && !seen.has(e.canonical), "duplicate identity");
    seen.add(e.path);
    seen.add(e.canonical);
    for (const url of e.targets) check(c.canonicals.has(url), "unresolved " + url);
    if (r.resourceType === "StructureDefinition") {
      const els = r.differential.element;
      check(els[0]?.path === r.type && r.fhirVersion === "4.0.1", "invalid differential root");
      check(new Set(els.map((el: any) => el.id)).size === els.length, "duplicate element id");
      if (r.type === "Extension")
        check(
          els.some((el: any) => el.id === "Extension.url" && el.fixedUri === r.url),
          "missing fixed extension URL"
        );
    }
    if (r.resourceType === "CodeSystem")
      check(
        new Set((r.concept ?? []).map((v: any) => v.code)).size === r.count && r.count === (r.concept?.length ?? 0),
        "duplicate code or incorrect count"
      );
    if (r.resourceType === "SearchParameter")
      check(r.base?.length && r.code && r.expression, "incomplete SearchParameter");
  }
}
