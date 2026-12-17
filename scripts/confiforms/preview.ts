// Offline review of staged FHIR resources only. Never serve a packet on a site.
import { readFileSync, writeFileSync } from "node:fs";
import { parseDocument, DomUtils } from "htmlparser2";
import { isTag, isText, type ChildNode } from "domhandler";
import { decodeHTML } from "entities";
import { dirname, join } from "node:path";
import type { Params } from "./source";
import { sourceId } from "./convert";

const esc = (x: unknown) =>
  String(x ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
type Definition = { collection: string; questionnaire: string; identifierSystem: string };
type Placement = {
  page: string;
  ordinal: number;
  collection?: string;
  root: { name: string; params: Params };
  columns: Params[];
};
const display = (a: any) => a.valueCoding?.display ?? a.valueReference?.reference ?? Object.values(a)[0];
const answer = (r: any, k: string) => r.item?.find((x: any) => x.linkId === k)?.answer;
const visible = (xs: any[], k: string) => xs.find((x) => x.linkId === k)?.text ?? k;
const warning = (s: string) => '<p class="warning">' + esc(s) + "</p>";

export function reviewPage(
  resources: any[],
  page: string,
  definitions: Definition[],
  placements: Placement[],
) {
  const evidence = resources.find((r) => r.resourceType + "/" + r.id === sourceId(page));
  if (!evidence) throw Error("Unknown source page");
  const xml = Buffer.from(evidence.content[0].attachment.data, "base64").toString();
  const dom = parseDocument(xml, { xmlMode: true, decodeEntities: false });
  const macros = DomUtils.findAll(
    (e) =>
      ["ac:structured-macro", "ac:macro"].includes(e.name) && e.attribs["ac:name"]?.startsWith("confiform"),
    dom.children,
  );
  const views = placements.filter((v) => v.page === page);
  const seen = new Set<Placement>();
  function block(view: Placement) {
    seen.add(view);
    const collection = definitions.find((r) => r.collection === view.collection);
    if (!collection) return warning("Source form unresolved. No records shown.");
    const q = resources.find((r) => r.resourceType === "Questionnaire" && r.id === collection.questionnaire);
    if (!q) return warning("Definition missing");
    const fields = q.item.filter((x: any) => x.type !== "display" && !x.readOnly);
    if (view.root.name === "confiform-entry-register") {
      const title = view.root.params.registrationButtonLabel ?? "View form";
      return (
        "<details><summary>" +
        esc(title) +
        "</summary><fieldset disabled><legend>Form preview</legend>" +
        fields
          .map(
            (x: any) =>
              "<label>" +
              esc(x.text) +
              (x.required ? " *" : "") +
              (x.item ?? []).map((i: any) => "<small>" + esc(i.text) + "</small>").join("") +
              (x.answerOption
                ? "<select" +
                  (x.repeats ? " multiple" : "") +
                  "><option></option>" +
                  x.answerOption.map((a: any) => "<option>" + esc(display(a)) + "</option>").join("") +
                  "</select>"
                : x.type === "text"
                  ? "<textarea></textarea>"
                  : '<input type="' +
                    ((
                      { boolean: "checkbox", date: "date", time: "time", decimal: "number" } as Record<
                        string,
                        string
                      >
                    )[x.type] ?? "text") +
                    '">') +
              "</label>",
          )
          .join("") +
        "</fieldset></details>"
      );
    }
    let rows = resources.filter(
      (r) =>
        r.resourceType === "QuestionnaireResponse" &&
        r.identifier?.system === collection.identifierSystem &&
        r.questionnaire === q.url + "|" + q.version,
    );
    const filter = view.root.params.filter;
    if (filter) {
      const predicate = /^([A-Za-z0-9_-]+):(true|false)$/.exec(filter);
      if (!predicate) return warning("Filter needs review. No records shown.");
      rows = rows.filter((r) => answer(r, predicate[1])?.[0]?.valueBoolean === (predicate[2] === "true"));
    }
    const specified = view.columns.map((v) => v.fieldName).filter(Boolean);
    const columns: string[] = specified.length ? specified : fields.map((x: any) => x.linkId);
    return (
      '<div class="scroll"><table><thead><tr>' +
      columns.map((k) => "<th>" + esc(visible(fields, k)) + "</th>").join("") +
      "</tr></thead><tbody>" +
      rows
        .map(
          (r) =>
            "<tr>" +
            columns.map((k) => "<td>" + esc(answer(r, k)?.map(display).join(", ")) + "</td>").join("") +
            "</tr>",
        )
        .join("") +
      "</tbody></table></div>" +
      (!rows.length ? warning("No matching responses in this packet. Source totals unverified.") : "")
    );
  }
  const tags = new Set([
    "p",
    "h1",
    "h2",
    "h3",
    "h4",
    "strong",
    "em",
    "ul",
    "li",
    "ol",
    "table",
    "thead",
    "th",
    "tr",
    "td",
    "tbody",
    "blockquote",
  ]);
  function render(n: ChildNode): string {
    if (isText(n)) return esc(decodeHTML(n.data));
    if (!isTag(n)) return "";
    if (["ac:parameter", "ac:plain-text-body", "script", "style"].includes(n.name)) return "";
    if (macros.includes(n)) {
      const view = views.find((v) => v.ordinal === macros.indexOf(n));
      if (view) return block(view);
      // Some definitions also host live views. Render only those controls,
      // keeping field settings and actions out of the visible page.
      if (n.attribs["ac:name"] === "confiform") {
        return n.children
          .filter(isTag)
          .filter((c) => c.name === "ac:rich-text-body")
          .flatMap((body) => body.children)
          .filter((c) => isTag(c) && views.some((v) => v.ordinal === macros.indexOf(c)))
          .map(render)
          .join("");
      }
      return "";
    }
    if (n.name === "br") return "<br>";
    const children = n.children.map(render).join("");
    return tags.has(n.name) ? "<" + n.name + ">" + children + "</" + n.name + ">" : children;
  }
  const body = dom.children.map(render).join("");
  if (seen.size !== views.length) throw Error("Nested placement needs explicit review");
  return `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; form-action 'none'"><title>Form migration review</title>
 <style>body{font:16px/1.5 system-ui;color:#182139;margin:3rem auto;padding:0 1rem;max-width:980px}aside,.warning{background:#fff1dc;padding:.7rem}details{margin:1rem 0}summary{font-weight:600;color:#4148ca;cursor:pointer}fieldset{border:1px solid #cbd2e1;margin:1rem 0;padding:1.5rem}label{display:block;margin:.75rem 0}input,textarea,select{display:block;max-width:100%;width:100%;padding:.45rem;box-sizing:border-box}input[type=checkbox]{width:auto}table{border-collapse:collapse}td,th{padding:.55rem;border:1px solid #dce1ec;text-align:left}th{background:#edf1fc}.scroll{overflow-x:auto}</style>
 <aside>Private import review · Read only · Source page ${esc(page)} · Rules and actions disabled</aside><h1>${esc(evidence.description)}</h1>${body}`;
}

if (import.meta.main) {
  const [packet, page, out] = process.argv.slice(2);
  if (!out || !/^\d+$/.test(page)) throw Error("Expected resources.ndjson PAGE_ID NEW_PRIVATE_FILE");
  const read = (name: string) =>
    readFileSync(join(dirname(packet), name + ".ndjson"), "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((x) => JSON.parse(x));
  const data = readFileSync(packet, "utf8")
    .trim()
    .split("\n")
    .map((x) => JSON.parse(x));
  writeFileSync(out, reviewPage(data, page, read("definitions"), read("placements")), {
    mode: 0o600,
    flag: "wx",
  });
}
