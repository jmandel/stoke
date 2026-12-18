import logo from "../logo.svg" with { type: "text" };
import { catalog } from "./catalog";
import type { Catalog, Entry } from "./catalog";
import { TOPICS } from "../live/topics";
import { styles } from "./styles";

let cached: Catalog | undefined;
const esc = (x: unknown) =>
  String(x ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
const code = (s: unknown) => "<code>" + esc(s) + "</code>";
function shell(title: string, body: string) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(
    title
  )} · Stoke</title><style>${styles}</style></head>
<body><header><nav><a href="/" class="brand">${logo} Stoke</a><a href="/reference">FHIR reference</a><a href="/llms.txt">Agent guide</a></nav></header><main>${body}</main></body></html>`;
}
const link = (e: Entry) => `<a href="${e.href}">${esc(e.title)}</a>`;
function index(c: Catalog, p: URLSearchParams) {
  const q = (p.get("q") ?? "").slice(0, 150).trim();
  const kind = p.get("kind"),
    base = p.get("base");
  const options = (values: string[], current: string | null) =>
    Array.from(new Set(values))
      .sort()
      .map((v) => `<option${v === current ? " selected" : ""}>${esc(v)}</option>`)
      .join("");
  const words = q.toLowerCase().split(/\s+/);
  const entries = c.entries.filter(
    (e) =>
      (!kind || kind === e.kind) &&
      (!base || e.bases.includes(base)) &&
      words.every(w => c.search.get(e.path)!.includes(w))
  );
  const kinds = [
    "Profile",
    "OperationDefinition",
    "SearchParameter",
    "Extension",
    "Questionnaire",
    "CodeSystem",
    "ValueSet",
    "Subscription topic",
  ];
  return shell(
    "FHIR reference",
    `<small>STOKE / FHIR R4</small><h1>FHIR reference</h1>
 <p>Explore the definitions shipped with Stoke. Profiles show differentials. Workflow codes come from the bundled workflows. Local labels and installed custom workflows are excluded.</p>
 <div class="links"><a href="/reference/definitions.json">Download FHIR Bundle</a><a href="/reference/index.json">JSON index</a><a href="/fhir/metadata">Server capabilities</a></div>
 <form action="/reference"><input type="search" aria-label="Find definitions" name="q" placeholder="Name, path, code or canonical" value="${esc(
   q
 )}">
 <select aria-label="Definition kind" name="kind"><option value="">All definitions</option>${options(
   c.entries.map((e) => e.kind),
   kind
 )}</select>
 <select aria-label="Resource context" name="base"><option value="">All contexts</option>${options(
   c.entries.flatMap((e) => e.bases),
   base
 )}</select><button>Find</button></form>
 <p class="stats">${entries.length} of ${c.entries.length} definitions ${
      q || kind || base ? '<a href="/reference">Clear filters</a>' : ""
    }</p>
 <div class="grid"><aside><strong>On this page</strong>${kinds
   .map((k) => {
     const n = entries.filter((e) => e.kind === k).length;
     return n ? `<a href="#${k.replace(" ", "-")}">${k} <span>${n}</span></a>` : "";
   })
   .join("")}</aside>
 <section>${kinds
   .map((k) => {
     const rows = entries.filter((e) => e.kind === k).sort((a, b) => a.title.localeCompare(b.title));
     return rows.length
       ? `<h2 id="${k.replace(" ", "-")}">${k}</h2>` +
           rows
             .map(
               (e) => `<article>${link(e)} <span>${esc(e.bases.join(" · "))}</span><div>${code(e.path)}</div></article>`
             )
             .join("")
       : "";
   })
   .join("")}</section></div>`
  );
}
function table(head: string[], rows: string[][]) {
  if (!rows.length) return "";
  return (
    '<div class="scroll"><table><thead><tr>' +
    head.map((h) => "<th>" + h + "</th>").join("") +
    "</tr></thead><tbody>" +
    rows.map((row) => "<tr>" + row.map((cell) => "<td>" + cell + "</td>").join("") + "</tr>").join("") +
    "</tbody></table></div>"
  );
}
function detail(c: Catalog, e: Entry) {
  const r = c.byPath.get(e.path);
  const ref = (url: string) => {
    const target = c.canonicals.get(url);
    return target ? link(target) : code(url);
  };
  let body = "";
  if (r.differential) {
    body =
      "<h2>Differential</h2><p>Each dash inherits the corresponding bound from the base definition.</p>" +
      table(
        ["Element or slice", "Min", "Max", "Constraints"],
        r.differential.element.map((el: any) => {
          const constraints = [
            esc(el.short ?? el.definition),
            ...(el.type ?? []).map((t: any) =>
              [
                code(t.code),
                ...(t.profile ?? []).map(ref),
                ...(t.targetProfile ?? []).map((url: string) => code(url.split("/").pop())),
              ].join(" · ")
            ),
          ];
          if (el.binding) constraints.push(esc(el.binding.strength) + " · " + ref(el.binding.valueSet));
          if (el.slicing) constraints.push("Slicing · " + esc(el.slicing.rules));
          for (const [key, val] of Object.entries(el))
            if (key.startsWith("fixed") || key.startsWith("pattern"))
              constraints.push(esc(key) + " " + code(JSON.stringify(val)));
          return [code(el.id), esc(el.min ?? "–"), esc(el.max ?? "–"), constraints.filter(Boolean).join("<br>")];
        })
      );
  } else if (e.kind === "OperationDefinition") {
    const paths = [r.system && "", r.type && r.resource?.[0] + "/", r.instance && r.resource?.[0] + "/<id>/"].filter(v=>typeof v==="string");
    body = "<h2>Invocation</h2>" + paths.map(path=>"<p>"+code("/fhir/"+path+"$"+r.code)+"</p>").join("") +
      "<p>"+(r.affectsState ? "Can change state." : "Read only.")+' See the <a href="/llms-full.txt">agent guide</a> for usage and <a href="/fhir/metadata">server capabilities</a> for enabled operations.</p>';
  } else if (e.kind === "SearchParameter") {
    body =
      "<h2>" +
      esc(r.type) +
      " search</h2>" +
      code(r.expression) +
      (r.target ? "<p>References " + esc(r.target.join(", ")) + "</p>" : "");
  } else if (e.kind === "CodeSystem" || e.kind === "ValueSet") {
    const system = r.compose ? c.byPath.get(c.canonicals.get(r.compose.include[0].system)?.path ?? "") : r;
    if (system)
      body =
        "<h2>Codes · " +
        esc(system.content) +
        "</h2>" +
        (system.concept?.length
          ? table(
              ["Code", "Display", "Definition"],
              system.concept.map((x: any) => [code(x.code), esc(x.display), esc(x.definition)])
            )
          : "<p>Instance labels are omitted.</p>");
  } else if (e.kind === "Questionnaire") {
    const rows: string[][] = [];
    const walk = (items: any[], parent = "") => {
      for (const i of items) {
        rows.push([
          code(parent + i.linkId),
          esc(i.text),
          esc(i.type) + (i.required ? " · required" : "") + (i.repeats ? " · repeats" : ""),
          (i.answerOption ?? []).map((x: any) => code(x.valueCoding.code)).join(" "),
        ]);
        walk(i.item ?? [], parent + i.linkId + "/");
      }
    };
    walk(r.item);
    body = "<h2>Items</h2>" + table(["Item path", "Question", "Type", "Answer codes"], rows);
  } else {
    const topic = TOPICS.find((t) => "topic-" + t.code === r.id)!;
    body =
      "<h2>Source · " +
      esc(topic.source) +
      "</h2>" +
      (topic.writeOnly ? "<p>Requires write access to the subject.</p>" : "") +
      table(
        ["Resource", "Interactions", "Trigger"],
        topic.triggers.map((t) => [code(t.resource), esc(t.interactions.join(", ")), esc(t.description)])
      ) +
      table(
        ["Filter", "Meaning"],
        topic.filters.map((f) => [code(f.name), esc(f.description)])
      );
  }
  const related = (heading: string, rows: Entry[]) =>
    rows.length
      ? "<h2>" +
        heading +
        "</h2>" +
        rows.map((x) => "<article>" + link(x) + " <span>" + esc(x.kind) + "</span></article>").join("")
      : "";
  return shell(
    e.title,
    `<small>${esc([e.kind, ...e.bases].join(" / "))}</small><h1>${esc(e.title)}</h1>${code(e.canonical)}<p>${esc(
      e.description
    )}</p>
 <div class="links"><a href="${e.json}">Definition JSON</a><a href="/reference">All definitions</a></div>${body}
 ${related(
   "Uses",
   c.entries.filter((x) => e.targets.includes(x.canonical))
 )}${related(
      "Used by",
      c.entries.filter((x) => x.targets.includes(e.canonical))
    )}`
  );
}
export function reference(req: Request): Response {
  if (!["HEAD", "GET"].includes(req.method))
    return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
  const c = (cached ??= catalog());
  const url = new URL(req.url),
    path = url.pathname.replace(/^\/reference\/?/, "");
  function send(body: string, type: string, status = 200) {
    return new Response(req.method === "HEAD" ? null : body, {
      status,
      headers: {
        "content-type": type + "; charset=utf-8",
        "content-security-policy":
          "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
        "x-content-type-options": "nosniff",
      },
    });
  }
  if (!path) return send(index(c, url.searchParams), "text/html");
  if (path === "index.json") return send(JSON.stringify(c.entries), "application/json");
  if (path === "definitions.json") return send(JSON.stringify(c.bundle), "application/fhir+json");
  const e = c.entries.find((e) => e.path === path.replace(/\.json$/, ""));
  if (!e) return send("Unknown definition", "text/plain", 404);
  return path.endsWith(".json")
    ? send(JSON.stringify(c.byPath.get(e.path), null, 2), "application/fhir+json")
    : send(detail(c, e), "text/html");
}
