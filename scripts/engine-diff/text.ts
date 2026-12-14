// Synthetic, independently labeled examples. No workplace exports.
const examples = [
  "FHIR Infrastructure meeting minutes. Review ballot comments.",
  "FHIR Infrastructure meeting. Action items from the previous minutes.",
  "FHIR &amp; terminology. Minutes from the vocabulary call.",
  "Discuss infrastructure improvements and calendar reminders.",
  "FHIR-1234: clarify the minimum cardinality.",
  "Confirm findings for FHIR 1234 and FHIR-5678.",
  "FHIR-12345: unrelated tracker entry.",
  "FHIR Questionnaires: constraints on answer options.",
  "Clarify Questionnaire behavior.",
  "QuestionnaireResponse.item.answer must be populated.",
  "Café terminology review.",
  "Cafe vocabulary review.",
  "Reopen a decision and record another vote.",
  "Reopened by the work group after a second vote.",
  "January ballot reconciliation.",
  "A ballot for January is open.",
  "Resolve the <b>ballot</b> reconciliation.",
  'Read the <a href="https://example.org/hiddenword">linked document</a>.',
  "SMART on FHIR. Discuss authorization.",
  "SMART App Launch on FHIR.",
];
export const corpus: any[] = Array.from({ length: 2000 }, (_, i) => ({
  resourceType: "Task",
  id: "item-" + i,
  status: "requested",
  intent: "order",
  authoredOn: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
  text: {
    status: "generated",
    div:
      '<div xmlns="http://www.w3.org/1999/xhtml">' +
      (examples[i] ??
        "Review issue " +
          i +
          " in the working group. " +
          (i % 5 === 0 ? "FHIR release discussion." : "Editorial updates.")) +
      "</div>",
  },
}));
for (const [i, contentString] of [
  "FHIR Infrastructure meeting minutes",
  "Meeting in January",
  "Minutes from the governance meeting",
  "Approval of minutes",
].entries())
  corpus.push({
    resourceType: "Communication",
    id: "comment-" + i,
    status: "completed",
    payload: [{ contentString }],
  });

// Expected hits describe the user's intent, not the syntax of either analyzer.
const cases: [string, number[], string?][] = [
  ["FHIR minutes", [0, 1, 2]],
  ['"meeting minutes"', [0]],
  ["minutes meeting", [0, 1]],
  ["FHIR-1234", [4, 5]],
  ["Questionnaire", [7, 8]],
  ["QuestionnaireResponse.item.answer", [9]],
  ["cafe", [10, 11]],
  ["reopen", [12, 13]],
  ['"ballot reconciliation"', [14, 16]],
  ["hiddenword", []],
  ['"SMART on FHIR"', [18]],
  ["meeting minutes", [0, 2], "Communication"],
];
const request = {
  redirect: "error",
  headers: { accept: "application/fhir+json", "accept-encoding": "identity", "cache-control": "no-cache" },
} as const;

export async function compareText(hapi: string, stoke: string) {
  for (const [query, want, kind = "Task"] of cases) {
    try {
      const param = kind === "Task" ? "_text" : "_content";
      const path = "/" + kind + "?" + param + "=" + encodeURIComponent(query) + "&_count=50&_total=accurate";
      const measurements = [
        { name: "hapi", root: hapi, times: [] as number[], ids: [] as number[] },
        { name: "stoke", root: stoke, times: [] as number[], ids: [] as number[] },
      ];
      for (let i = 0; i <= 20; i++) {
        for (const run of i % 2 ? [...measurements].reverse() : measurements) {
          const start = performance.now();
          const r = await fetch(run.root + path, request);
          const b: any = await r.json();
          run.times.push(performance.now() - start);
          if (!r.ok || b.resourceType !== "Bundle")
            throw Error(run.name + path + " " + JSON.stringify(b).slice(0, 500));
          const ids = (b.entry ?? [])
            .filter((e: any) => e.resource.resourceType === kind)
            .map((e: any) => Number(e.resource.id.split("-")[1]))
            .sort((a: number, b: number) => a - b);
          if (ids.length !== b.total || (i && JSON.stringify(ids) !== JSON.stringify(run.ids)))
            throw Error(
              "Incomplete or unstable " + run.name + path + " " + JSON.stringify({ ids, total: b.total })
            );
          run.ids = ids;
        }
      }
      const results = measurements.map(({ name, times, ids }) => {
        const first = times.shift()!;
        times.sort((a, b) => a - b);
        return {
          name,
          ids,
          missed: want.filter((id) => !ids.includes(id)),
          extra: ids.filter((id) => !want.includes(id)),
          ms: [first, times[9], times[18], times[19]].map((n) => +n.toFixed(2)),
        };
      });
      console.log(JSON.stringify({ query, param, want, results }));
    } catch (e) {
      console.error(query, String(e));
      process.exitCode = 1;
    }
  }

  // The palette asks for eight candidates. Test broad terms with a known order.
  for (const query of ["FHIR", "review"]) {
    const path = "/Task?_text=" + query + "&_sort=-authored-on&_count=8&_total=accurate";
    const runs = [hapi, stoke].map((root) => ({ root, times: [] as number[], total: 0, ids: [] as number[] }));
    for (let i = 0; i <= 20; i++)
      for (const run of i % 2 ? [...runs].reverse() : runs) {
        const start = performance.now();
        const r = await fetch(run.root + path, request);
        const b: any = await r.json();
        run.times.push(performance.now() - start);
        if (!r.ok || b.resourceType !== "Bundle") throw Error(JSON.stringify(b).slice(0, 500));
        const ids = b.entry.map((e: any) => Number(e.resource.id.split("-")[1]));
        if (i && (run.total !== b.total || JSON.stringify(run.ids) !== JSON.stringify(ids)))
          throw Error("Unstable order");
        run.total = b.total;
        run.ids = ids;
      }
    const results = runs.map(({ root, times, total, ids }) => {
      const first = times.shift()!;
      times.sort((a, b) => a - b);
      return { root, total, ids, ms: [first, times[9], times[18], times[19]].map((n) => +n.toFixed(2)) };
    });
    console.log(JSON.stringify({ query, sort: "-authored-on", results }));
  }
}
