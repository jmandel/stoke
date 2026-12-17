import { cellText, type Row } from "../../src/forms/summary";
import { decodeHTML } from "entities";

// Some ConfiForms fields contain a single link (including an empty href).
// Render its label as text. Never inject the stored HTML.
const anchor = /^\s*<a\s+href="([^"]*)"(?:\s+title="[^"]*")?\s*>([^<>]*)<\/a>\s*$/i;
export function archiveValue(value: string) {
  const match = anchor.exec(value);
  if (!match) return value;
  const href = decodeHTML(match[1]).trim();
  const label = decodeHTML(match[2]).trim() || href;
  if (!/^https?:\/\//i.test(href) || !URL.canParse(href)) return label;
  return (
    <a href={href} rel="noreferrer">
      {label}
    </a>
  );
}

// The imported author may be absent or different from the person named in
// the answers. Use a record label for navigation only, never as attribution.
export function archiveRecordLabel(cells: Row["cells"]) {
  function value(key: string) {
    const raw = cellText(cells.get(key)).trim();
    const link = anchor.exec(raw);
    const label = link ? decodeHTML(link[2]).trim() : raw;
    if (!label || label === "REDACTED" || /<[^>]+>/.test(label)) return "";
    return label;
  }
  const person = [value("fname"), value("lname")].filter(Boolean).join(" ");
  return (
    value("sessiontitle") ||
    value("question") ||
    value("TopicName") ||
    value("PublishedName") ||
    value("ig") ||
    value("HL7WGKey") ||
    value("FormName") ||
    value("tempIDbase") ||
    person ||
    value("organization") ||
    "View response"
  );
}
