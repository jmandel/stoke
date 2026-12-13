import { createContext, useContext } from "react";
import { marked, type Tokens } from "marked";
import { FileCode2 } from "lucide-react";
import { Markdown } from "../Markdown";

export const PollArchive = createContext(false);
export function ArchiveNotice({ page }: { page: string }) {
  return (
    <div className="poll-archive">
      <div>
        <strong>Archived poll</strong>
        <span>Original choices are shown. The export omitted individual votes and poll comments.</span>
      </div>
      <a target="_blank" rel="noopener" href={"/fhir/Questionnaire/cf-poll-" + page.slice(3)}>
        <FileCode2 size={15} />
        Questionnaire
      </a>
    </div>
  );
}

// Restrict the special layout to the two-column agenda with one vote per row.
// Leave unusual tables, saved result tables and ordinary prose to Markdown.
export function pollQuestion(text: string) {
  return text
    .replace(/!\[([^\]]+)\]\(https?:\/\/[^)]+\)(?=\[)/g, "$1 ")
    .replace(/(\[([A-Z][A-Z0-9_]+-\d+)\]\(\/browse\/\2\)) \(\1\)/g, "$1")
    .replace(/(\]\(\/pages\/[^)]+\))(?=[a-zA-Z])/g, "$1 ");
}
export function pollRows(table: Tokens.Table) {
  if (table.header.length !== 2 || !table.rows.length || table.header[1].text.trim()) return;
  const rows = [];
  for (const cells of table.rows) {
    const match = /^\*\*Vote: (.+?)\*\* \(options: (.+)\)$/.exec(cells[1].text);
    if (!match || !cells[0].text.trim()) return;
    rows.push({ question: pollQuestion(cells[0].text), title: match[1], options: match[2] });
  }
  return rows;
}

export function PollText({ text, className }: { text: string; className?: string }) {
  const archive = useContext(PollArchive);
  if (!archive || !text.includes("**Vote:")) return <Markdown wiki text={text} className={className} />;
  const tokens = marked.lexer(text);
  // Keep reference-style links intact when a page needs a shared definition map.
  if (Object.keys(tokens.links).length) return <Markdown wiki text={text} className={className} />;
  const parts: React.ReactNode[] = [];
  let offset = 0;
  for (const token of tokens) {
    if (token.type !== "table") continue;
    const rows = pollRows(token as Tokens.Table);
    if (!rows) continue;
    const start = text.indexOf(token.raw, offset);
    if (start < 0) continue;
    if (start > offset)
      parts.push(<Markdown wiki key={"before" + offset} text={text.slice(offset, start)} className={className} />);
    const shared = rows.length > 1 && rows.every((r) => r.options === rows[0].options);
    parts.push(
      <section key={start} className="poll-sheet">
        <header>
          <Markdown wiki text={token.header[0].text} />
          <span>
            {rows.length} {rows.length === 1 ? "item" : "items"}
          </span>
        </header>
        {shared && <div className="poll-choices">Choices for each item · {rows[0].options}</div>}
        <ol>
          {rows.map((r, i) => (
            <li key={i}>
              <div className="poll-question">
                <Markdown wiki text={r.title} />
              </div>
              <Markdown wiki text={r.question} />
              {!shared && <div className="poll-choices">Choices · {r.options}</div>}
            </li>
          ))}
        </ol>
      </section>,
    );
    offset = start + token.raw.length;
  }
  if (offset < text.length) parts.push(<Markdown wiki key="tail" text={text.slice(offset)} className={className} />);
  return <>{parts}</>;
}
