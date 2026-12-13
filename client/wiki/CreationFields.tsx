import { useState } from "react";
import { type Page } from "../../src/wiki/model";
import { parseCreation, suggestedTitle } from "../../src/wiki/creation";
import { dayAt } from "../../src/wiki/minutes";
import { igIndex, igTemplate } from "../../src/wiki/igProposal";
import { useTree } from "../tree";
import { useWorkspace } from "../workspace";

// Choose a destination explicitly. A label filter or a list of matches on the
// same page can't tell us which branch a new child belongs in.
export function CreationFields({ page, source }: { page: Page; source?: string }) {
  const prior = parseCreation(source ?? "");
  const spaces = useWorkspace((s) => s.spaces);
  const [key, choose] = useState(prior?.space ?? spaces.find((s) => s.id === page.space)?.key ?? "");
  const space = spaces.find((s) => s.key === key);
  const tree = useTree(space?.id);
  const here = page.type === "wiki-page" && page.space === space?.id ? (page.draftOf ?? page.id) : "";
  const [parent, under] = useState(prior?.parent ?? here);
  const [template, select] = useState(prior?.template ?? "");
  const [needle, search] = useState("");
  const [pattern, change] = useState(prior?.title ?? "");
  const proposal = key === "FHIR" && template === igTemplate;
  const destination = proposal ? igIndex : parent;
  const destName = destination === here && here ? page.title : tree?.byId.get(destination)?.title;
  const valid = tree?.templates.some((t) => t.id === template);
  const matches = needle.trim() ? tree?.search(needle).slice(0, 10) : tree?.latest.slice(0, 6);
  const today = dayAt(Intl.DateTimeFormat().resolvedOptions().timeZone);
  return (
    <>
      <label>
        Link label
        <input
          className="input"
          name="text"
          required
          placeholder="Create from template"
          defaultValue={prior?.label ?? ""}
        />
      </label>
      <label>
        Space
        <select
          className="input"
          name="space"
          required
          value={key}
          onChange={(e) => {
            const next = e.target.value;
            choose(next);
            select("");
            search("");
            under(
              page.type === "wiki-page" && spaces.find((s) => s.key === next)?.id === page.space
                ? (page.draftOf ?? page.id)
                : "",
            );
          }}
        >
          <option value="">Choose a space</option>
          {spaces.map((s) => (
            <option key={s.id} value={s.key}>
              {s.name}
            </option>
          ))}
        </select>
      </label>
      <label>
        Template
        <select
          className="input"
          name="template"
          required
          value={valid ? template : ""}
          onChange={(e) => select(e.target.value)}
        >
          <option value="">
            {!tree ? "Loading templates…" : tree.templates.length ? "Choose a template" : "No published templates here"}
          </option>
          {tree?.templates.map((t) => (
            <option key={t.id} value={t.id}>
              {t.title}
            </option>
          ))}
        </select>
      </label>
      <input type="hidden" name="parent" value={destName ? destination : ""} />
      {destination ? (
        <div className="creation-parent">
          <span>
            Under <strong>{destName || (!tree ? "Loading…" : "Page unavailable")}</strong>
          </span>
          {!proposal && (
            <button className="button small" type="button" onClick={() => under("")}>
              Change
            </button>
          )}
        </div>
      ) : (
        <>
          <label>
            Under
            <input
              className="input"
              type="search"
              placeholder="Find a parent page"
              value={needle}
              onChange={(e) => search(e.target.value)}
            />
          </label>
          <div className="creation-picker">
            {here && !needle && (
              <button className="folio-jump" type="button" onClick={() => under(here)}>
                This page · {page.title}
              </button>
            )}
            {matches
              ?.filter((r) => needle || r.id !== here)
              .map((r) => (
                <button
                  className="folio-jump"
                  type="button"
                  key={r.id}
                  onClick={() => {
                    under(r.id);
                    search("");
                  }}
                >
                  {r.title}
                </button>
              ))}
            {!matches?.length && needle && <p>No matching pages</p>}
          </div>
        </>
      )}
      <label>
        Suggested page title (optional)
        <input
          className="input"
          name="suggestion"
          placeholder="@currentDate @spaceKey agenda"
          value={pattern}
          onChange={(e) => change(e.target.value)}
        />
      </label>
      <small>
        {pattern ? suggestedTitle(pattern, today, space) : "Use @currentDate, @spaceKey or @spaceName."} The author can
        change the title before creating a draft.
      </small>
    </>
  );
}
