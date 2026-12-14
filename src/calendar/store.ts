import { NS, CS_KIND, SYS_SPACE_KEY } from "../model";
import { scanPages, ScanCountMismatch } from "../scan";
import type { Owner, Call } from "./types";
import { fromAppointment } from "./model";

export const catalogID = "calendar-directory";
const ownerURL = NS + "/StructureDefinition/calendar-host";
const wgmURL = NS + "/StructureDefinition/calendar-wgm";
export function catalog(owners: Owner[], wgm: string[]) {
  return {
    resourceType: "Basic",
    id: catalogID,
    code: { coding: [{ system: CS_KIND, code: "calendar-directory" }] },
    extension: [
      ...owners.map((o) => ({
        url: ownerURL,
        extension: [
          { url: "id", valueString: o.id },
          { url: "name", valueString: o.name },
          ...(o.space ? [{ url: "space", valueString: o.space }] : []),
          ...(o.lists ?? []).map((valueString) => ({
            url: "list",
            valueString,
          })),
        ],
      })),
      ...wgm.map((valueDate) => ({ url: wgmURL, valueDate })),
    ],
  };
}
export function directory(resource: any, groups: any[]) {
  const ext: any[] = resource?.extension ?? [];
  const result: Owner[] = ext
    .filter((e) => e.url === ownerURL)
    .map((e) => {
      const get = (url: string) =>
        e.extension.find((f: any) => f.url === url)?.valueString;
      return {
        id: get("id"),
        name: get("name"),
        space: get("space"),
        lists: e.extension
          .filter((f: any) => f.url === "list")
          .map((f: any) => f.valueString),
      };
    });
  for (const g of groups) {
    const space = g.identifier?.find(
      (x: any) => x.system === SYS_SPACE_KEY
    )?.value;
    if (!space || result.some((o) => o.space === space)) continue;
    result.push({ id: g.id, name: g.name || space, space });
  }
  const wgm = ext
    .filter((e) => e.url === wgmURL)
    .map((e) => e.valueDate)
    .sort();
  return { owners: result.sort((a, b) => a.name.localeCompare(b.name)), wgm };
}

export function createStore(upstream: string, secret: string) {
  const get = async (path: string) => {
    const r = await fetch(upstream.replace(/\/$/, "") + "/" + path, {
      headers: { accept: "application/fhir+json", "cache-control": "no-cache" },
      redirect: "error",
    });
    if (path === "Basic/" + catalogID && r.status === 404) return null;
    if (!r.ok) throw Error("Calendar read failed with HTTP " + r.status);
    return r.json() as Promise<any>;
  };
  async function readDirectory() {
    const groups: any[] = [];
    for await (const page of scanPages(
      "Group?_elements=id,name,identifier&_count=500",
      get
    ))
      groups.push(...page);
    return directory(await get("Basic/" + catalogID), groups);
  }
  async function readCalls() {
    const result: Call[] = [];
    // Include undated templates for series edits. Calendar views filter dates later.
    for await (const page of scanPages("Appointment?_count=500", get, 2)) {
      for (const r of page) {
        const c = fromAppointment(r, secret);
        if (c) result.push(c);
      }
    }
    return result;
  }
  // Deduplicate concurrent loads. A concurrent create can change the offset
  // window, so retry a count mismatch with a fresh scan.
  let index: Promise<Call[]> | undefined;
  let hosts: ReturnType<typeof readDirectory> | undefined;
  const load = () =>
    (hosts ??= readDirectory().catch((e) => {
      hosts = undefined;
      throw e;
    }));
  const list = () =>
    (index ??= readCalls()
      .catch((e) => {
        if (e instanceof ScanCountMismatch) return readCalls();
        throw e;
      })
      .catch((e) => {
        index = undefined;
        throw e;
      }));
  return {
    list,
    owners: async () => (await load()).owners,
    wgm: async () => (await load()).wgm,
    invalidate() {
      index = undefined;
      hosts = undefined;
    },
    replace(rows: Call[]) {
      if (!index) return;
      const ids = new Set(rows.map((c) => c.id));
      index = index.then((old) => [
        ...old.filter((c) => !ids.has(c.id)),
        ...rows,
      ]);
    },
  };
}
