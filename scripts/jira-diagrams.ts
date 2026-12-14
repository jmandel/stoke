// Refresh only the structural, non-personal components of the published workflows.
import { Database } from "bun:sqlite";
import { gunzipSync } from "node:zlib";
import { writeFileSync } from "node:fs";
const db = new Database(process.argv[2], { readonly: true });
const diagrams: any[] = [];
for (const project of ["FHIR", "CDA", "BALDEF", "BALLOT"]) {
  const rows = new Map<string, any>();
  for (const { key, body } of db
    .query<any, [string]>(
      "select key,body from raw where kind='workflow' and key like ? order by key"
    )
    .all(project + "|%"))
    rows.set(
      key.slice(project.length + 1),
      JSON.parse(gunzipSync(body).toString())
    );
  const mappings = rows.get("statuses");
  if (!mappings?.length)
    throw Error("Missing workflow collection for " + project);
  for (const type of mappings) {
    const name = rows.get("type|" + type.id + "|mapping").workflowName;
    const { statuses, transitions } = rows.get("diagram|" + name).layout;
    const nodes = new Map(
      statuses.map((s: any) => [s.id, s.initial ? null : s.name])
    );
    const screens = rows.get("screens|" + name)?.sources ?? [];
    const edges = transitions
      .map((t: any) => {
        if (!nodes.has(t.sourceId) || !nodes.has(t.targetId))
          throw Error("unmapped node");
        const from = nodes.get(t.sourceId),
          to = nodes.get(t.targetId);
        const screen = screens
          .find((s: any) => s.fromStatus.name === from)
          ?.targets.find(
            (a: any) => a.transitionName === t.name && a.toStatus.name === to
          )?.screen;
        return {
          id: t.actionId,
          name: t.name,
          from,
          to,
          ...(screen ? { screen: screen.name } : {}),
        };
      })
      .sort(
        (a: any, b: any) =>
          a.id - b.id || String(a.from).localeCompare(String(b.from))
      );
    const prior = diagrams.find((d) => d.name === name);
    if (prior) {
      const graph = (es: any[]) =>
        JSON.stringify(
          es.map(({ id, name, from, to }) => [id, name, from, to])
        );
      if (graph(edges) !== graph(prior.edges))
        throw Error("Shared workflow changed");
      if (!prior.projects.includes(project)) prior.projects.push(project);
      if (!prior.types.includes(type.name)) prior.types.push(type.name);
      if (
        JSON.stringify(prior.states) !==
        JSON.stringify(
          type.statuses.map((s: any) => ({
            name: s.name,
            category: s.statusCategory.key,
          }))
        )
      )
        throw Error("Shared workflow statuses differ");
    } else
      diagrams.push({
        name,
        projects: [project],
        types: [type.name],
        states: type.statuses.map((s: any) => ({
          name: s.name,
          category: s.statusCategory.key,
        })),
        edges,
      });
  }
}
// One sample per status in the private collector. Keep field names and
// required flags only. Never export issue keys, option lists or field values.
for (const d of diagrams) {
  const forms = new Map<string, number>();
  d.observedForms = [];
  for (const project of d.projects) {
    for (const { key, body } of db
      .query<any, [string]>(
        "select key,body from raw where kind='transitions' and key like ? order by key"
      )
      .all(project + "|%")) {
      const from = key.split("|")[1];
      for (const t of JSON.parse(gunzipSync(body).toString()).transitions ??
        []) {
        const edge = d.edges.find(
          (e: any) =>
            e.id === Number(t.id) &&
            e.from === from &&
            e.to === t.to?.name &&
            e.name === t.name
        );
        if (!edge) continue;
        const shape = Object.entries(t.fields ?? {})
          .map(([id, f]: [string, any]) => ({
            id,
            name: f.name,
            required: !!f.required,
          }))
          .sort((a, b) => a.id.localeCompare(b.id));
        const signature = JSON.stringify(shape);
        if (!forms.has(signature)) {
          forms.set(signature, forms.size);
          d.observedForms.push(shape);
        }
        edge.observed ??= {};
        edge.observed[project] = forms.get(signature);
      }
    }
  }
}
db.close();
writeFileSync(
  new URL("../src/workflow/jira-diagrams.json", import.meta.url),
  JSON.stringify(diagrams, null, 2) + "\n"
);
