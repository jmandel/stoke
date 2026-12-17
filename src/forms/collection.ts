import { scheduleUrl } from "../connectathon/schedule";
import { CS_KIND, NS } from "../model";

export type Collection = {
  id: string;
  title: string;
  home: string;
  questionnaire: string;
  status: "open" | "closed" | "archived";
  start?: string;
  end?: string;
  submit: "signed-in-readers" | "disabled";
  amend: "author" | "editors" | "disabled";
  visibility: "readers" | "private";
  versionId?: string;
};
// Shared documents stay in progress. A register allows many such records.
export const isSharedDocument = (c?: Partial<Pick<Collection, "amend">>) => c?.amend === "editors";
export const documentCollectionSystem = NS + "/identifier/document-collection";
export const collectionProfile = NS + "/StructureDefinition/page-form-collection";
export const collectionResponseProfile = NS + "/StructureDefinition/page-form-response";
export const collectionCode = { system: CS_KIND, code: "form-collection" };
const ext = (key: string) => NS + "/StructureDefinition/" + key;
export const collectionReferenceUrl = ext("form-collection");
export const collectionExtension = (id: string) => ({
  url: collectionReferenceUrl,
  valueReference: { reference: "Basic/" + id },
});
const ref = (s: any, kind: string) =>
  typeof s === "string" &&
  s.startsWith(kind + "/") &&
  /^(?!\.{1,2}$)[a-zA-Z0-9.-]{1,64}$/.test(s.slice(kind.length + 1))
    ? s.slice(kind.length + 1)
    : undefined;
function single(r: any, key: string) {
  const list = Array.isArray(r?.extension) ? r.extension.filter((e: any) => e?.url === ext(key)) : [];
  return list.length === 1 ? list[0] : undefined;
}
export const responseCollection = (qr: any) => ref(single(qr, "form-collection")?.valueReference?.reference, "Basic");
export const isCollection = (r: any) =>
  r?.resourceType === "Basic" &&
  r.code?.coding?.some((c: any) => c.system === collectionCode.system && c.code === collectionCode.code);
export function collectionResource(c: Collection): any {
  return {
    resourceType: "Basic",
    id: c.id,
    code: { coding: [collectionCode] },
    extension: [
      { url: ext("collection-title"), valueString: c.title },
      { url: ext("collection-home"), valueReference: { reference: "Composition/" + c.home } },
      { url: ext("collection-questionnaire"), valueCanonical: c.questionnaire },
      ...(["status", "submit", "amend", "visibility"] as const).map((key) => ({
        url: ext("collection-" + key),
        valueCode: c[key],
      })),
      ...(c.start || c.end
        ? [
            {
              url: ext("collection-period"),
              valuePeriod: { ...(c.start && { start: c.start }), ...(c.end && { end: c.end }) },
            },
          ]
        : []),
    ],
  };
}
export function collectionOf(r: any): Collection | undefined {
  if (!isCollection(r) || !r.id || !Array.isArray(r.extension)) return;
  const field = (s: string) => single(r, "collection-" + s);
  const title = field("title")?.valueString;
  const home = ref(field("home")?.valueReference?.reference, "Composition");
  const questionnaire = field("questionnaire")?.valueCanonical;
  const status = field("status")?.valueCode;
  const submit = field("submit")?.valueCode;
  const amend = field("amend")?.valueCode;
  const visibility = field("visibility")?.valueCode;
  const period = field("period")?.valuePeriod;
  const { start, end } = period ?? {};
  if (
    !home ||
    typeof title !== "string" ||
    !title.trim() ||
    typeof questionnaire !== "string" ||
    !/^[^|\s]+\|[^|\s]+$/.test(questionnaire) ||
    !["open", "closed", "archived"].includes(status) ||
    !["signed-in-readers", "disabled"].includes(submit) ||
    !["author", "editors", "disabled"].includes(amend) ||
    (amend === "editors" && visibility !== "readers") ||
    !["readers", "private"].includes(visibility) ||
    r.extension.length !== (period ? 8 : 7) + (single(r, "session-directory")?.url === scheduleUrl ? 1 : 0) ||
    (period && !start && !end) ||
    [start, end].some(
      (d) =>
        d !== undefined &&
        (typeof d !== "string" ||
          !/^\d{4}-\d\d-\d\dT.+(?:Z|[+-]\d\d:\d\d)$/.test(d) ||
          !Number.isFinite(Date.parse(d))),
    ) ||
    (start && end && Date.parse(start) >= Date.parse(end))
  )
    return;
  return {
    id: r.id,
    title,
    home,
    questionnaire,
    status,
    submit,
    amend,
    visibility,
    start,
    end,
    versionId: r.meta?.versionId,
  };
}

export function effectiveStatus(c: Collection, now = Date.now()): Collection["status"] | "scheduled" {
  if (c.status !== "open") return c.status;
  if (c.start && Date.parse(c.start) > now) return "scheduled";
  if (c.end && Date.parse(c.end) <= now) return "closed";
  return "open";
}
