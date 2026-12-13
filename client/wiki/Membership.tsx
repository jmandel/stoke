import React, { useState } from "react";
import { Users } from "lucide-react";
import { roles, attendanceBlocks } from "../../src/wiki/attendance";
import { dayAt } from "../../src/wiki/minutes";
import { compositionToPage } from "../../src/wiki/model";
import { permitted } from "../../src/workflow/access";
import { capacities, onDay, rosterFor, rosterId, termsOf, type Term } from "../../src/wiki/membership";
import { useWorkspace, identify, notify } from "../workspace";
import { read, write, ApiError } from "../api";
import { useData } from "../useData";
import { Overlay } from "./Overlay";

export async function fetchRoster(space: string, signal?: AbortSignal) {
  try {
    const g = await read("Group/" + rosterId(space), signal);
    return { terms: termsOf(g), version: String(g.meta.versionId) };
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) return { terms: [] as Term[], version: "" };
    throw e;
  }
}
export function useRoster(space?: string) {
  return useData(space ? "terms/" + space : "", (s) => fetchRoster(space!, s));
}
export function Members({ space }: { space: string }) {
  const [open, show] = useState(false);
  return (
    <>
      <button className="button members-launch" aria-label="Members &amp; terms" title="Members &amp; terms" onClick={() => show(true)}>
        <Users />
        Members &amp; terms
      </button>
      {open && <Manage space={space} close={() => show(false)} />}
    </>
  );
}
function Manage({ space, close }: { space: string; close: () => void }) {
  const group = useWorkspace((s) => s.spaces.find((g) => g.id === space));
  const { data, error } = useRoster(space);
  return (
    <Overlay heading={(group?.key ?? space) + " · Members & terms"} close={close}>
      {error ? <p role="alert">{error}</p> : data ? <Roster space={space} {...data} /> : <p>Loading terms…</p>}
    </Overlay>
  );
}

type Pick = { name: string; role: Term["role"] };
function Roster({ space, terms, version }: { space: string; terms: Term[]; version: string }) {
  const manage=useWorkspace(s=>permitted(s.spaces.find(g=>g.id===space)?.authority,s.me,"manage-terms"));
  const users = useWorkspace((s) => s.users);
  const refresh = useWorkspace((s) => s.refresh);
  const [day, show] = useState(() => dayAt(Intl.DateTimeFormat().resolvedOptions().timeZone));
  const [editing, select] = useState<{ term: Term; index: number; version: string; terms: Term[] } | null>(null);
  const [text, search] = useState("");
  const [problem, fail] = useState("");
  const [busy, wait] = useState(false);
  const [suggestions, suggest] = useState<Pick[]>();
  const [history, expand] = useState(false);
  const term = editing?.term;
  const active = onDay(terms, day);
  const activeIds = new Set(active.map((t) => t.person));
  function begin(index: number, source?: Pick) {
    fail("");
    select({
      index,
      terms,
      version,
      term: index >= 0 ? terms[index] : { role: source?.role ?? "member", person: "", start: "" },
    });
    search(source?.name || "");
  }
  function patch(value: Partial<Term>) {
    if (editing) select({ ...editing, term: { ...editing.term, ...value } });
  }
  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (!editing || busy) return;
    wait(true);
    fail("");
    try {
      if (!(await identify())) return;
      const list = [...editing.terms];
      list[editing.index < 0 ? list.length : editing.index] = editing.term;
      const group = rosterFor(space, list);
      await write(
        "PUT",
        "Group/" + group.id,
        group,
        editing.version ? { "If-Match": 'W/"' + editing.version + '"' } : {},
      );
      show(editing.term.start);
      select(null);
      refresh();
      await useWorkspace.getState().reload();
      notify("Term saved");
    } catch (e: any) {
      fail(e.message);
      refresh();
    } finally {
      wait(false);
    }
  }
  async function fromPage(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    fail("");
    suggest(undefined);
    const match = String(new FormData(e.currentTarget).get("source"))
      .trim()
      .match(/^(?:https?:\/\/[^/]+)?(?:\/pages\/)?([a-zA-Z0-9.-]{1,64})(?:[?#].*)?$/);
    if (!match) return fail("Use a Stoke page URL or page ID.");
    try {
      const page = compositionToPage(await read("Composition/" + match[1]));
      if (page.space !== space || page.status === "preliminary" || page.type !== "wiki-page")
        throw Error("Choose published minutes from this space.");
      const candidates: Pick[] = [];
      for (const section of page.sections)
        for (const block of attendanceBlocks(section.markdown))
          for (const p of block.attendance.people) {
            if (p.role === "guest" || candidates.some((c) => c.name === p.name && c.role === p.role)) continue;
            candidates.push({ name: p.name, role: p.role });
          }
      if (!candidates.length) throw Error("No named roles in a Stoke attendance roll on that page.");
      suggest(candidates);
    } catch (e: any) {
      fail(e.message);
    }
  }
  return (
    <>
      <p className="muted">
        Current chairs and co-chairs can edit submitted FHIR feedback and move it through the workflow.
        Terms also supply the attendance list for minutes. {manage ? "Changing a term can change access immediately." : "Issue administrators manage terms."}
      </p>
      {problem && <p role="alert">{problem}</p>}
      {editing && term ? (
        <form onSubmit={save}>
          <label>
            Person
            {term.person ? (
              <button
                type="button"
                className="folio-jump"
                onClick={() => {
                  patch({ person: "" });
                  search("");
                }}
              >
                {users.get(term.person)?.name || term.person} · Change
              </button>
            ) : (
              <input
                className="input"
                autoFocus
                value={text}
                onChange={(e) => search(e.target.value)}
                placeholder="Find by name or account"
              />
            )}
          </label>
          {!term.person && text.trim() && (
            <div className="terms-matches">
              {[...users.values()]
                .filter((u) =>
                  (u.name + " " + u.id + " " + (u.login || "")).toLowerCase().includes(text.trim().toLowerCase()),
                )
                .slice(0, 8)
                .map((u) => (
                  <button className="folio-jump" key={u.id} type="button" onClick={() => patch({ person: u.id })}>
                    {u.name} · {u.id}
                  </button>
                ))}
            </div>
          )}
          <label>
            Role
            <select
              className="input"
              value={term.role}
              onChange={(e) => patch({ role: e.target.value as Term["role"] })}
            >
              {Object.entries(capacities).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
          </label>
          <div className="wgm-line">
            <label>
              First day
              <input
                className="input"
                required
                type="date"
                value={term.start}
                onChange={(e) => patch({ start: e.target.value })}
              />
            </label>
            <label>
              Last day (inclusive)
              <input
                className="input"
                type="date"
                min={term.start}
                value={term.end ?? ""}
                onChange={(e) => patch({ end: e.target.value || undefined })}
              />
            </label>
          </div>
          {editing.version !== version && <p role="alert">The roster changed. Cancel and check the current terms.</p>}
          <footer>
            <button
              type="button"
              className="button"
              disabled={busy}
              onClick={() => {
                select(null);
                fail("");
              }}
            >
              Cancel
            </button>
            <button className="button primary" disabled={!term.person || busy || editing.version !== version}>
              Save term
            </button>
          </footer>
        </form>
      ) : (
        <>
          <div className="wgm-line">
            <label>
              As of
              <input type="date" className="input" value={day} onChange={(e) => show(e.target.value)} />
            </label>
            <button className="button" onClick={() => expand(!history)} aria-pressed={history}>
              All terms
            </button>
            {manage && <button className="button primary" onClick={() => begin(-1)}>
              Add term
            </button>}
          </div>
          <p>
            {activeIds.size} {activeIds.size === 1 ? "person" : "people"} with recorded terms on this date
          </p>
          {terms.map((t, i) =>
            history || (t.start <= day && (!t.end || t.end >= day)) ? (
              <button className="folio-jump" key={i} disabled={!manage} onClick={() => begin(i)}>
                <span>
                  {users.get(t.person)?.name ?? t.person} · {roles[t.role]}
                  <br />
                  <small>
                    {t.start} – {t.end || "ongoing"}
                  </small>
                </span>
              </button>
            ) : null,
          )}
          {manage && <details>
            <summary>Review names from minutes</summary>
            <p>Check identities and appointment dates before adding anyone. Guests are excluded.</p>
            <form onSubmit={fromPage}>
              <label>
                Minutes URL or page ID
                <input className="input" name="source" required />
              </label>
              <button className="button">Find names</button>
            </form>
            {suggestions?.map((p, i) => (
              <button key={i} className="folio-jump" onClick={() => begin(-1, p)}>
                {p.name} · {roles[p.role]}
              </button>
            ))}
          </details>}
        </>
      )}
    </>
  );
}
