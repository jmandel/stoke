// Client consumer for the batched Space Home bootstrap (window.__stokeSsr.spaceHome or GET /api/space/:key/home).
// Seeds the outline tree, page composition, comments, collections, attachments, and assigned issues in one shot
// while strictly isolating cache entries by acting-as identity (`me`) and workspace revision.

import { actingAsId, workspaceFetch } from "../src/fhir";
import type { SpaceHomePayload } from "../src/server/spaceHome";
import { assignedPage, assignedPath } from "./issues/assignedQueue";
import { seedTree, type Row, type Tree } from "./tree";
import { seedDataCache } from "./useData";
import { useWorkspace } from "./workspace";

interface CachedPageBoot {
  payload: SpaceHomePayload;
  me: string;
  rev: number;
  at: number;
}

const TTL_MS = 15_000;
const pageBootById = new Map<string, CachedPageBoot>();
const inflightByKey = new Map<string, Promise<SpaceHomePayload | undefined>>();

useWorkspace.subscribe((next, prev) => {
  if (next.me === prev.me) return;
  pageBootById.clear();
  inflightByKey.clear();
});

function hydrate(payload: SpaceHomePayload, me: string, rev: number): Tree {
  const tree = seedTree(payload.spaceId, (payload.outline ?? []) as Row[], rev);
  if (payload.homeId) {
    pageBootById.set(payload.homeId, { payload, me, rev, at: Date.now() });
    if (payload.homeUnit && payload.assignedIssuesBundle) {
      try {
        const path = assignedPath(payload.homeUnit);
        const page = assignedPage(payload.assignedIssuesBundle, payload.homeUnit);
        seedDataCache(path, page, me, rev, "0");
      } catch {
        // Ignore malformed/mismatched bundle; AssignedIssues will fall back to normal fetch.
      }
    }
  }
  return tree;
}

/** Synchronously consume anonymous SSR spaceHome payload if present and matching. */
export function consumeSsrSpaceHome(spaceKey?: string): SpaceHomePayload | undefined {
  const { me, revision } = useWorkspace.getState();
  if (me) return undefined;
  const ssr = (globalThis as any).__stokeSsr;
  const payload = ssr?.spaceHome as SpaceHomePayload | undefined;
  if (!payload) return undefined;
  if (spaceKey && payload.spaceKey !== spaceKey) return undefined;
  delete ssr.spaceHome;
  delete ssr.spaceOutline;
  hydrate(payload, "", revision);
  return payload;
}

/** Fetch GET /api/space/:key/home in one batched round-trip and hydrate all space-home caches. */
export function loadSpaceHome(spaceKey: string): Promise<Tree | undefined> {
  const ssr = consumeSsrSpaceHome(spaceKey);
  if (ssr) return Promise.resolve(seedTree(ssr.spaceId, (ssr.outline ?? []) as Row[]));

  const { me, revision } = useWorkspace.getState();
  const key = `${me}\0${spaceKey}`;
  let pending = inflightByKey.get(key);
  if (!pending) {
    const user = actingAsId();
    pending = workspaceFetch(
      new URL(`/api/space/${encodeURIComponent(spaceKey)}/home`, location.origin),
      {
        method: "GET",
        redirect: "error",
        headers: {
          accept: "application/json",
          ...(user ? { "x-stoke-acting-as": user } : {}),
        },
      },
      fetch,
    )
      .then(async (res) => {
        if (!res.ok) return undefined;
        return (await res.json()) as SpaceHomePayload;
      })
      .catch(() => undefined)
      .finally(() => {
        if (inflightByKey.get(key) === pending) inflightByKey.delete(key);
      });
    inflightByKey.set(key, pending);
  }
  return pending.then((payload) => {
    if (!payload) return undefined;
    if (useWorkspace.getState().me !== me) return undefined;
    return hydrate(payload, me, revision);
  });
}

/** Peek hydrated home-page data (composition, comments, draft) for ReadPage initial render. */
export function peekSpaceHomePage(pageId: string): SpaceHomePayload | undefined {
  consumeSsrSpaceHome();
  const hit = pageBootById.get(pageId);
  if (!hit) return undefined;
  const { me, revision } = useWorkspace.getState();
  if (hit.me !== me || hit.rev !== revision || Date.now() - hit.at > TTL_MS) {
    pageBootById.delete(pageId);
    return undefined;
  }
  return hit.payload;
}

/** Peek hydrated attachments for a space home page ("Composition/<id>"). */
export function peekSpaceHomeAttachments(subject: string): any[] | undefined {
  if (!subject.startsWith("Composition/")) return undefined;
  const payload = peekSpaceHomePage(subject.slice("Composition/".length));
  return payload && Array.isArray(payload.attachments) ? payload.attachments : undefined;
}
