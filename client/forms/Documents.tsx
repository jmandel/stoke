import { useState } from "react";
import { ArrowRight, FileText } from "lucide-react";
import type { QuestionnaireResponse } from "../../src/forms/model";
import { Link } from "../workspace";
import { useListFilters } from "../useListFilters";
import { filterPath } from "../filterParams";
import { collectionPath } from "./collections";

export function sourcePage(row: QuestionnaireResponse) {
  const id = row.subject?.reference?.match(/^Composition\/([A-Za-z0-9.-]{1,64})$/)?.[1];
  if (!id || id === "." || id === "..") return;
  return { id, title: row.subject.display?.trim() || "Page " + id };
}

export function matchesDocument(row: QuestionnaireResponse, text: string) {
  const page = sourcePage(row);
  const label = [page?.title, page?.id, row.authored, row.id].join(" ").toLowerCase();
  return text
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .every((word) => label.includes(word));
}

export function DocumentLinks({ rows }: { rows: QuestionnaireResponse[] }) {
  const [limit, more] = useState(50);
  return (
    <>
      <ul className="fc-documents">
        {rows.slice(0, limit).map((row) => {
          const page = sourcePage(row);
          return (
            <li key={row.id}>
              <Link to={"/responses/" + row.id}>
                <FileText size={16} />
                <span>{page?.title || "Response " + row.id}</span>
              </Link>
              {row.authored && <time dateTime={row.authored}>{row.authored.slice(0, 10)}</time>}
              {page && (
                <Link to={"/pages/" + page.id} className="fc-source" aria-label={"Source page · " + page.title}>
                  Source page
                </Link>
              )}
            </li>
          );
        })}
      </ul>
      {rows.length > limit && (
        <button className="button" onClick={() => more(limit + 50)}>
          Show more responses
        </button>
      )}
    </>
  );
}

export function TemplateDocuments({ rows, id }: { rows: QuestionnaireResponse[]; id: string }) {
  const { text, search, params } = useListFilters("documents");
  const filtered = rows.filter((row) => matchesDocument(row, text));
  return (
    <section>
      <div className="fm-line">
        <h2>Completed responses</h2>
        <Link to={filterPath(collectionPath(id), { q: params.get("q") || "" })}>
          View collection <ArrowRight size={14} />
        </Link>
      </div>
      <div className="fm-line">
        <input
          className="input fc-document-search"
          type="search"
          aria-label="Search responses"
          placeholder="Search by page title or date"
          value={text}
          onChange={(e) => search(e.target.value)}
        />
        <small aria-live="polite">
          {filtered.length} of {rows.length}
        </small>
      </div>
      {!filtered.length ? (
        <p className="muted">{rows.length ? "No responses match your search." : "No completed responses."}</p>
      ) : (
        <DocumentLinks rows={filtered} />
      )}
    </section>
  );
}
