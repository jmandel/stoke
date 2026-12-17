import { FileText } from "lucide-react";
import { useState } from "react";
import { formTitle, type Questionnaire } from "../../src/forms/model";
import { pageUrl } from "../../src/wiki/urls";
import { all } from "../api";
import { Wait } from "../process/common";
import { useData } from "../useData";
import { replaceFilters, useListFilters } from "../useListFilters";
import { Link, useWorkspace } from "../workspace";
import { pageRow, pagesQuery, templateFamilies } from "./pageDirectory";

export function StructuredPages({
  forms,
  error,
  initial,
}: {
  forms?: Questionnaire[];
  error?: string;
  initial?: string;
}) {
  const { params, text, search } = useListFilters("structured-pages");
  const key = params.get("space") || "",
    requested = params.get("template") || initial || "",
    sort = params.get("sort") || "";
  const spaces = useWorkspace((s) => s.spaces);
  const [limit, setLimit] = useState(50);
  const pages = useData("structured-pages", async (signal) => (await all(pagesQuery, signal)).map(pageRow));
  const wikiIds = Array.from(
    new Set(pages.data?.flatMap((p) => (p.template?.startsWith("wiki:") ? [p.template.slice(5)] : [])) || []),
  );
  const wiki = useData(wikiIds.join(","), (signal) =>
    all("Composition?_elements=title&_count=500&_id=" + wikiIds.join(","), signal),
  );
  if (!pages.data || !forms || (wikiIds.length && !wiki.data))
    return <Wait error={pages.error || error || wiki.error} />;
  const groups = new Map(spaces.map((s) => [s.id, s]));
  const names = new Map<string, string>(forms.map((q) => [q.id!, formTitle(q)]));
  for (const template of wiki.data ?? []) names.set("wiki:" + template.id, template.title);
  const family = templateFamilies(forms);
  const selected = family(requested);
  const kinds = new Set<string>(),
    usedSpaces = new Set<string>();
  for (const page of pages.data) {
    if (page.template) kinds.add(family(page.template));
    if (page.space) usedSpaces.add(page.space);
  }
  if (selected) kinds.add(selected);
  const name = (id: string) => names.get(id) || "Template unavailable";
  const words = text.trim().toLowerCase().split(/\s+/);
  const rows = pages.data
    .filter((row) => {
      const group = groups.get(row.space || "");
      if ((key && key !== group?.key) || (selected && selected !== family(row.template || ""))) return false;
      const label = [row.title, group?.key, group?.name, names.get(row.template || ""), row.date]
        .join(" ")
        .toLowerCase();
      return words.every((word) => label.includes(word));
    })
    .sort(
      (a, b) =>
        (sort === "name" ? 0 : (b.date || "").localeCompare(a.date || "")) || a.title.localeCompare(b.title),
    );
  return (
    <>
      <div className="fc-filters">
        <input
          type="search"
          className="input"
          aria-label="Find structured pages"
          placeholder="Search pages, templates or spaces"
          value={text}
          onChange={(e) => search(e.target.value, { tab: "pages", template: selected, home: "" })}
        />
        <select
          className="input"
          aria-label="Page template"
          value={selected}
          onChange={(e) => replaceFilters({ tab: "pages", template: e.target.value, home: "" })}
        >
          <option value="">All page templates</option>
          {[...kinds]
            .sort((a, b) => name(a).localeCompare(name(b)))
            .map((id) => (
              <option key={id} value={id}>
                {name(id)}
              </option>
            ))}
        </select>
        <select
          className="input"
          aria-label="Space"
          value={key}
          onChange={(e) =>
            replaceFilters({ tab: "pages", space: e.target.value, template: selected, home: "" })
          }
        >
          <option value="">All spaces</option>
          {spaces
            .filter((s) => usedSpaces.has(s.id) || s.key === key)
            .map((s) => (
              <option key={s.id} value={s.key}>
                {s.name}
              </option>
            ))}
        </select>
        <select
          className="input"
          aria-label="Sort by"
          value={sort}
          onChange={(e) =>
            replaceFilters({ tab: "pages", sort: e.target.value, template: selected, home: "" })
          }
        >
          <option value="">Recently published</option>
          <option value="name">Page title</option>
        </select>
      </div>
      <div className="fm-line">
        <span className="muted" aria-live="polite">
          {rows.length.toLocaleString()} {rows.length === 1 ? "page" : "pages"}
          {selected ? " using " + name(selected) : ""}
        </span>
        {!!(key || selected || text) && (
          <button
            className="button small"
            onClick={() => search("", { tab: "pages", template: "", space: "", home: "" })}
          >
            Clear filters
          </button>
        )}
      </div>
      <div className="fc-list">
        {rows.slice(0, limit).map((row) => (
          <Link key={row.id} to={pageUrl(row)} className={"fc-page" + (selected ? " fc-same-template" : "")}>
            <FileText size={17} />
            <strong>{row.title}</strong>
            {!selected && <span className="fc-kind">{name(row.template || "")}</span>}
            <span title={groups.get(row.space || "")?.name}>{groups.get(row.space || "")?.key}</span>
            <time>{row.date}</time>
          </Link>
        ))}
      </div>
      {!rows.length && (
        <p className="muted">
          {pages.data.length
            ? "No pages match these filters."
            : "Published pages with structured fields will appear here."}
        </p>
      )}
      {limit < rows.length && (
        <button className="button" onClick={() => setLimit(limit + 50)}>
          Show more pages
        </button>
      )}
    </>
  );
}
