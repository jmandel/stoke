import {pageUrl} from "../../src/wiki/urls";
import { useEffect, useState } from "react";
import { Archive } from "lucide-react";
import { archiveRoot } from "../../src/wiki/archive";
import type { Page } from "../../src/wiki/model";
import { identify, Link, notify, useWorkspace } from "../workspace";
import { loadTree } from "../tree";
import { all, write } from "../api";
import { Overlay } from "./Overlay";

export async function changeArchive(page: Page, count: number, restore = false) {
  await write(
    "POST",
    "Composition/" + page.id + (restore ? "/$restore" : "/$archive"),
    {
      resourceType: "Parameters",
      parameter: [{ name: "count", valueInteger: count }],
    },
    { "If-Match": 'W/"' + page.versionId + '"' },
  );
  useWorkspace.getState().refresh();
  void loadTree(page.space!, true).catch(() => {});
  notify((restore ? "Restored " : "Archived ") + count + (count === 1 ? " page" : " pages"));
}

function useArchived(space: string) {
  const [pages, set] = useState<any[]>();
  const [error, fail] = useState("");
  const revision = useWorkspace((s) => s.revision);
  useEffect(() => {
    const ac = new AbortController();
    all(
      "Composition?subject=Group/" +
        space +
        "&category=archived&status=final,amended&_elements=title,category&_count=500",
      ac.signal,
    )
      .then((items) => {
        if (!ac.signal.aborted) {
          set(items);
          fail("");
        }
      })
      .catch((e) => {
        if (!ac.signal.aborted) fail(e.message);
      });
    return () => ac.abort();
  }, [space, revision]);
  return { pages, error };
}

export function ArchiveNotice({ page, refresh }: { page: Page; refresh: () => void }) {
  const root = archiveRoot(page.raw);
  const { pages, error } = useArchived(page.space!);
  const [busy, wait] = useState(false);
  const [problem, fail] = useState("");
  const count = pages?.filter((p) => archiveRoot(p) === root).length;
  async function restore() {
    if (!count || busy) return;
    wait(true);
    try {
      if (await identify()) {
        await changeArchive(page, count, true);
        refresh();
      }
    } catch (e) {
      fail((e as Error).message);
    } finally {
      wait(false);
    }
  }
  return (
    <div className="folio-banner">
      <Archive size={16} /> Archived · Direct links still work. Restore to publish changes.
      {root === page.id ? (
        <button className="button small" disabled={!count || busy} onClick={restore}>
          Restore {count ? count + (count === 1 ? " page" : " pages") : "branch"}
        </button>
      ) : (
        <Link to={"/pages/" + root}>View archived branch</Link>
      )}
      {(error || problem) && <span role="alert">{problem || error}</span>}
    </div>
  );
}

function ArchivedPages({ space, close }: { space: string; close: () => void }) {
  const { pages, error } = useArchived(space);
  const [query, search] = useState("");
  const found = pages?.filter((p) => p.title?.toLowerCase().includes(query.trim().toLowerCase()));
  return (
    <Overlay heading="Archived pages" close={close}>
      <div className="organize">
        <input
          className="input"
          aria-label="Filter archived pages"
          placeholder="Filter archived pages"
          value={query}
          onChange={(e) => search(e.target.value)}
        />
        <div className="organize-body">
          {error ? (
            <p role="alert">{error}</p>
          ) : !found ? (
            <span className="spinner" />
          ) : found.length ? (
            found.map((p) => (
              <Link key={p.id} className="paper-row" to={pageUrl(p)}>
                {p.title}
              </Link>
            ))
          ) : (
            <p>{query ? "No matching pages" : "No archived pages in this space"}</p>
          )}
        </div>
      </div>
    </Overlay>
  );
}

export function SpaceArchive({ space }: { space: string }) {
  const [open, show] = useState(false);
  return (
    <>
      <button className="button quiet small" onClick={() => show(true)}>
        <Archive size={15} />
        Archived pages
      </button>
      {open && <ArchivedPages space={space} close={() => show(false)} />}
    </>
  );
}
