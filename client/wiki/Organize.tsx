import { useState, useMemo, useDeferredValue } from "react";
import { changeArchive } from "./Archive";
import { Archive, FolderInput, Copy, Check } from "lucide-react";
import { Overlay } from "./Overlay";
import { useTree, loadTree } from "../tree";
import { go, identify, notify, useWorkspace } from "../workspace";
import { write } from "../api";
import { startPage } from "../../src/wiki/api";
import { toText } from "../../src/wiki/draft";
import type { Page } from "../../src/wiki/model";
import { pageLinksOf, transclusionsOf, splitRef, pageLinksStored } from "../../src/blocks/model";
import { EXT } from "../../src/model";
import { branchIds, placements } from "../../src/wiki/placement";

export function Organize({ page, onClose }: { page: Page; onClose: () => void }) {
  const spaces = useWorkspace((s) => s.spaces);
  const [version] = useState(page.versionId);
  const stale = page.versionId !== version;
  const [archive, archiving] = useState(false);
  const [copy, mode] = useState(false);
  const [target, space] = useState(page.space!);
  const [parent, under] = useState(page.parent || "");
  const [position, place] = useState("auto");
  const [query, filter] = useState("");
  const term = useDeferredValue(query);
  const [name, rename] = useState("Copy of " + page.title);
  const cross = target !== page.space && !copy;
  const [review, preview] = useState<{
    key: string;
    pages: number;
    drafts: number;
    archived: number;
    preliminary: number;
    warnings: string[];
  }>();
  const [busy, wait] = useState(false);
  const [error, fail] = useState("");
  const source = useTree(page.space);
  const tree = useTree(target);
  const group = spaces.find((g) => g.id === target);
  const branch = useMemo(() => branchIds(source?.latest || [], page.id), [source, page.id]);
  const found = useMemo(
    () =>
      tree
        ?.search(term)
        .filter((r) => copy || !branch.has(r.id))
        .slice(0, 75) ?? [],
    [tree, term, copy, branch],
  );
  const rootOnly =
    !!tree && !!source && (copy ? !tree.byId.size : !cross ? branch.size === tree.byId.size : !tree.byId.size);
  const siblings = useMemo(
    () => (tree?.children.get(parent) || []).filter((r) => r.id !== page.id),
    [tree, parent, page.id],
  );
  const before = position === "auto" ? undefined : position === "last" ? "" : position.slice(7);
  const plan = useMemo(() => {
    if (!tree || copy) return [];
    try {
      return placements(
        cross ? [...tree.latest, { id: page.id, title: page.title }] : tree.latest,
        page.id,
        parent || undefined,
        before,
      );
    } catch {
      return [];
    }
  }, [tree, copy, cross, page.id, page.title, parent, before]);
  const issues = useMemo(() => {
    if (!tree || !copy) return [];
    const text = toText(page);
    const names = new Set([
      ...pageLinksOf(text).map((l) => l.page),
      ...transclusionsOf(text).map((t) => splitRef(t.ref).page),
    ]);
    const links = pageLinksStored(page.raw, EXT.link);
    const warnings: string[] = [];
    for (const title of names) {
      if (!title) continue;
      const candidates = tree.latest.filter((r) => r.title.toLowerCase() === title.toLowerCase());
      const prior = links.find((l) => l.text === title)?.target;
      if (candidates.length > 1) warnings.push(title + " · multiple matches");
      else if (prior && candidates.length && prior !== "Composition/" + candidates[0].id)
        warnings.push(title + " · different local target");
      else if (!candidates.length) warnings.push(title + " · no local match");
    }
    if (target !== page.space && text.includes("/fhir/Binary/")) warnings.push("Files still link to the originals.");
    return warnings;
  }, [tree, copy, page, target]);
  const path = tree
    ?.path(parent)
    .map((r) => r.title)
    .join(" / ");
  const ready = archive
    ? !stale && !!source?.byId.has(page.id)
    : !stale &&
      !!tree &&
      !!source &&
      (!parent || tree.byId.has(parent)) &&
      (copy
        ? !!name.trim()
        : !(rootOnly && !cross) &&
          !!plan.length &&
          (cross || parent !== (page.parent || "") || plan[0].order !== page.order));
  function locate(id: string) {
    preview(undefined);
    under(id);
    place("auto");
    filter("");
    fail("");
  }
  function change(next: boolean) {
    archiving(false);
    mode(next);
    space(page.space!);
    locate(page.parent || "");
  }
  async function submit() {
    if (!ready || busy) return;
    wait(true);
    fail("");
    try {
      const author = await identify();
      if (!author) return;
      if (archive) {
        await changeArchive(page, branch.size);
        onClose();
        return;
      }
      if (copy) {
        const created = await startPage({
          author,
          space: target,
          title: name.trim(),
          parent: parent || undefined,
          sections: page.sections,
        });
        useWorkspace.getState().refresh();
        go("/pages/" + created.id + "/edit");
        return;
      }
      const ref = (name: string, id: string) => ({ name, valueReference: { reference: "Composition/" + id } });
      const result = await write(
        "POST",
        "Composition/" + page.id + "/$move",
        {
          resourceType: "Parameters",
          parameter: [
            ...(cross
              ? [
                  { name: "space", valueReference: { reference: "Group/" + target } },
                  review ? { name: "review", valueString: review.key } : { name: "preview", valueBoolean: true },
                ]
              : []),
            parent ? ref("parent", parent) : { name: "root", valueBoolean: true },
            ...(before === undefined ? [] : [before ? ref("before", before) : { name: "last", valueBoolean: true }]),
          ],
        },
        { "If-Match": `W/"${page.versionId}"` },
      );
      if (cross && !review) {
        const args = result.parameter;
        const count = (name: string) => args.find((x: any) => x.name === name)?.valueInteger;
        const key = args.find((x: any) => x.name === "review")?.valueString;
        if (!key) throw Error("The server did not return a move preview.");
        preview({
          key,
          pages: count("pages"),
          drafts: count("drafts"),
          archived: count("archived"),
          preliminary: count("preliminary"),
          warnings: args.filter((x: any) => x.name === "warning").map((x: any) => x.valueString),
        });
        return;
      }
      useWorkspace.getState().refresh();
      if (cross) void loadTree(page.space!, true).catch(() => {});
      void loadTree(target, true).catch(() => {});
      notify("Moved to " + (path || group?.name));
      onClose();
    } catch (e) {
      preview(undefined);
      fail((e as Error).message);
    } finally {
      wait(false);
    }
  }
  return (
    <Overlay
      heading="Organize page"
      close={() => {
        if (!busy) onClose();
      }}
    >
      <div className="organize">
        <div className="folio-choices">
          <button disabled={busy} aria-pressed={!copy && !archive} onClick={() => change(false)}>
            <FolderInput /> Move branch
          </button>
          <button disabled={busy} aria-pressed={copy} onClick={() => change(true)}>
            <Copy />
            Copy page
          </button>
          <button
            disabled={busy}
            aria-pressed={archive}
            onClick={() => {
              change(false);
              archiving(true);
            }}
          >
            <Archive /> Archive
          </button>
        </div>
        {review ? (
          <div className="organize-body">
            <h3>Move {page.title}</h3>
            <p>
              From {spaces.find((g) => g.id === page.space)?.name} to{" "}
              <strong>
                {group?.name}
                {path ? " / " + path : " / Space root"}
              </strong>
            </p>
            <p>
              {review.pages} {review.pages === 1 ? "page" : "pages"} · {review.drafts} shared drafts · {review.archived}{" "}
              archived · {review.preliminary} unpublished
            </p>
            <p>Page IDs, history, discussions and files stay linked. Archived pages stay archived.</p>
            <div className="organize-preview">
              <strong>Access</strong>
              <p>
                Both demo spaces are readable by everyone. Neither inherits parent restrictions. Space-scoped agents
                will need access to {group?.key} to edit these pages after the move.
              </p>
              {plan.length > 1 && <p>Also updates positions on {plan.length - 1} destination siblings.</p>}
            </div>
            <h3>Links and live lists</h3>
            <p>
              Stored links keep their targets. Check title matches before the next publish. Lists scoped to this space
              will use {group?.key}.
            </p>
            {!!review.warnings.length && (
              <ul>
                {review.warnings.map((w) => (
                  <li key={w}>{w}</li>
                ))}
              </ul>
            )}
          </div>
        ) : archive ? (
          <div className="organize-body">
            <strong>Archive {branch.size === 1 ? "this page" : branch.size + " pages"}?</strong>
            <p>
              These pages leave the page tree, search and live lists. Links, history and drafts stay available. Restore
              the branch from Archived pages in your space.
            </p>
            {source?.latest
              .filter((r) => branch.has(r.id))
              .map((r) => (
                <div className="paper-row" key={r.id}>
                  {r.title}
                </div>
              ))}
          </div>
        ) : (
          <div className="organize-body" inert={busy}>
            <div className="folio-fields">
              {copy ? (
                <label>
                  Draft title
                  <input className="input" value={name} onChange={(e) => rename(e.target.value)} />
                </label>
              ) : (
                <p>
                  <strong>{page.title}</strong>{" "}
                  {branch.size > 1 ? "and " + (branch.size - 1) + " descendant pages" : ""}
                </p>
              )}
              <label>
                Destination space
                <select
                  className="input"
                  data-initial={rootOnly || undefined}
                  value={target}
                  onChange={(e) => {
                    space(e.target.value);
                    locate("");
                  }}
                >
                  {spaces.map((g) => (
                    <option value={g.id} key={g.id}>
                      {g.name}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            {rootOnly ? (
              <p className="organize-root">
                {tree.byId.size
                  ? "This branch contains every page in the space. Choose another space to move it."
                  : "This space has no published pages. The page will go at the top level."}
              </p>
            ) : (
              <>
                <label>
                  Find a parent in {group?.key}
                  <input
                    data-initial
                    className="input"
                    type="search"
                    placeholder="Filter page titles"
                    value={query}
                    onChange={(e) => filter(e.target.value)}
                  />
                </label>
                <div className="organize-results">
                  <button aria-pressed={!parent} onClick={() => locate("")}>
                    Space root{!parent && <Check />}
                  </button>
                  {!tree ? (
                    <p>Loading pages…</p>
                  ) : (
                    found.map((r) => (
                      <button key={r.id} aria-pressed={parent === r.id} onClick={() => locate(r.id)}>
                        <span>
                          {r.title}
                          <small>
                            {tree
                              .path(r.id)
                              .slice(0, -1)
                              .map((x) => x.title)
                              .join(" / ") || group?.key}
                          </small>
                        </span>
                        {parent === r.id && <Check />}
                      </button>
                    ))
                  )}
                  {tree && !found.length && <p>No matching parent pages</p>}
                </div>
              </>
            )}
            {!copy && !rootOnly && (
              <label>
                Position
                <select className="input" value={position} onChange={(e) => place(e.target.value)}>
                  <option value="auto">Alphabetical after ordered pages</option>
                  {siblings.map((r) => (
                    <option value={"before:" + r.id} key={r.id}>
                      Before {r.title}
                    </option>
                  ))}
                  <option value="last">Last</option>
                </select>
              </label>
            )}
            <div className="organize-preview">
              <strong>
                {group?.key}
                {path ? " / " + path : " / Space root"}
              </strong>
              <p>
                {copy
                  ? "Copies published text into a new shared draft. Children, discussion and version history stay with the original. Review links and live queries before publishing."
                  : cross
                    ? "Review access and links before moving the branch."
                    : "Page links and access stay the same. Children follow their parent. Unpublished text stays in the shared draft."}
              </p>
              {copy && target !== page.space && (
                <p>The destination space governs edits to this copy. All demo spaces are readable.</p>
              )}
              {plan.length > 1 && <p>Also sets positions on {plan.length - 1} siblings to keep them in order.</p>}
              {issues.length > 0 && (
                <ul>
                  {issues.map((m) => (
                    <li key={m}>{m}</li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        )}
        {(error || stale) && (
          <p role="alert">{stale ? "The published page changed. Reopen this dialog to review it." : error}</p>
        )}
        <footer>
          <button disabled={busy} className="button" onClick={review ? () => preview(undefined) : onClose}>
            {review ? "Back" : "Cancel"}
          </button>
          <button className="button primary" disabled={!ready || busy} onClick={submit}>
            {busy
              ? cross && !review
                ? "Checking…"
                : "Saving…"
              : cross
                ? review
                  ? "Move branch to " + group?.key
                  : "Review move"
                : archive
                  ? "Archive branch"
                  : copy
                    ? "Create copy as draft"
                    : "Move page"}
          </button>
        </footer>
      </div>
    </Overlay>
  );
}
