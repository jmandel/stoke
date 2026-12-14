import { basicToTracker, trackerToBasic, EXT } from "../src/model";

// One query spans both trackers and repeats a subset of the CDA issues.
// Give each Task a distinct key while keeping the stock rehearsal definition.
export function workbenchSeed(seed: any[]) {
  const find = (kind: string, id: string) =>
    seed.find((r) => r.resourceType === kind && r.id === id);
  const fhir = find("Basic", "tracker-fhir");
  const base = basicToTracker(fhir);
  const cda = "tracker-cda";
  fhir.extension.find(
    (e: any) => e.url === EXT.trackerCounter
  ).valueInteger = 2;
  seed.push(
    trackerToBasic({ ...base, id: cda, key: "CDA", name: "CDA", counter: 28 })
  );
  find("Group", "community").extension.push({
    url: EXT.spaceTracker,
    valueReference: { reference: "Basic/" + cda },
  });
  function add(tracker: string, key: string, owner: string) {
    const task = structuredClone(find("Task", "feedback"));
    task.id = "work-" + key.toLowerCase();
    task.extension.find(
      (e: any) => e.url === EXT.issueTracker
    ).valueReference.reference = "Basic/" + tracker;
    task.identifier[0].value = key;
    task.description = "Review example " + key;
    task.owner = { reference: "Practitioner/" + owner };
    seed.push(task);
  }
  add(fhir.id, "FHIR-2", "drew");
  for (let i = 1; i <= 28; i++) add(cda, "CDA-" + i, i % 2 ? "sam" : "drew");
}
