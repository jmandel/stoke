// Additional tabs while following a draft. Space filtering runs on the local outline in Stoke.
import { api, Fault, log, stats } from "./load-live";

const words =
  "minutes agenda infrastructure fhir connectathon 2026 2025 workflow meeting guide proposals publication ballot data".split(
    " ",
  );
const spaces = ["cf-fhiri", "cf-fmg", "cf-fhir"];
type Page = { id: string; title: string; template?: boolean };

export async function pageWork(people: string[], start: number, seconds: number) {
  const times: Record<string, number[]> = {};
  const distinct = new Set<string>();
  let opened = 0;
  const now = () => performance.now();
  async function journey(i: number, actor: string) {
    const get = (path: string) => api(path, "GET", undefined, actor);
    async function search(path: string) {
      const bundle = await get(path);
      if (bundle.resourceType !== "Bundle" || bundle.type !== "searchset") throw new Fault("invalid search");
      return (bundle.entry ?? []).map((e: any) => e.resource);
    }
    const before = now(),
      global = i % 2 === 1;
    const term = words[Math.floor(i / 2) % words.length];
    let options: Page[];
    if (global) {
      // First result set from the signed-in search palette, including the author's matches.
      const pages =
        "Composition?type=wiki-page&status=amended,final&category:not=archived&_elements=title,subject,date,author,attester&_sort=-date&title:contains=" +
        term;
      const [hits] = await Promise.all([
        search(pages + "&_count=24"),
        search(pages + "&author=Practitioner/" + actor + "&_count=5"),
        search(
          "Task?_elements=identifier,description,lastModified,owner,requester&_sort=-modified&summary:contains=" +
            term +
            "&_count=16",
        ),
        search("Questionnaire?status=active&title:contains=" + term + "&_elements=title,date&_count=8"),
      ]);
      options = hits.filter((x: Page) => x.title?.toLowerCase().includes(term));
    } else {
      const outline: Page[] = await get("Group/" + spaces[(i / 2) % spaces.length] + "/$outline");
      if (!Array.isArray(outline) || !outline.length) throw new Fault("empty outline");
      const imported = outline.filter((p) => !p.template && /^cf-\d+$/.test(p.id));
      const matching = imported.filter((p) => p.title.toLowerCase().includes(term));
      options = matching.length ? matching : imported;
    }
    (times[global ? "palette" : "outline"] ??= []).push(now() - before);
    if (!options.length) return;
    const choice = options[(i * 13) % options.length];
    if (!/^[A-Za-z0-9.-]{1,64}$/.test(choice.id)) throw new Fault("invalid page");
    const ref = "Composition/" + choice.id;
    const t = now();
    const page = await get(ref);
    if (page.id !== choice.id || page.resourceType !== "Composition") throw new Fault("wrong page");
    await Promise.all([
      search("Communication?part-of=" + ref + "&_sort=-sent&_count=100"),
      search("DocumentReference?related=" + encodeURIComponent(ref) + "&status=current&_count=100"),
    ]);
    (times.page ??= []).push(now() - t);
    distinct.add(ref);
    opened++;
  }
  await Promise.all(
    people.map(async (actor, index) => {
      for (let i = index; i < (people.length * seconds) / 18; i += people.length) {
        const wait = start + (i * 18000) / people.length - now();
        if (wait > 0) await Bun.sleep(Math.ceil(wait));
        if (process.exitCode) return;
        await journey(i, actor);
      }
    }),
  );
  log({
    phase: "pages",
    participants: people.length,
    opened,
    distinct: distinct.size,
    ms: Object.fromEntries(Object.entries(times).map(([k, v]) => [k, stats(v)])),
  });
}
