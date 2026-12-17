import type { Cycle, Draft } from "./cycles";
import { cycleResource, scheduledForm } from "./cycles-resource";

// Synthetic fixtures deliberately have no BALDEF IDs. Every instant is relative
// to seed time, including a separate designated out-of-cycle round.
export function demoCycles(owner: string, now: number) {
  const day = (n: number) => new Date(now + n * 86400000).toISOString();
  const year = new Date(now).getUTCFullYear();
  const row = (code: string, title: string, specification: string, path: string): Draft => ({
    code,
    title,
    specification,
    version: "demo-1",
    level: "STU",
    scope: "Full guide",
    group: "Demo work group",
    packageUrl: "https://hl7.org/fhir/" + path,
    trackerUrl: "https://jira.hl7.org/projects/FHIR",
    outOfCycle: false,
    state: "scheduled",
    exception: "",
  });
  const cycle: Cycle = {
    code: "demo-Jan",
    name: "January " + (year + 1) + " · Demo",
    announcement: "Practice signup and voting with synthetic appointments. All dates are relative to setup.",
    policy: "Demo 1",
    outOfCycle: false,
    published: true,
    signup: day(-1),
    cutoff: day(7),
    opens: day(7),
    ends: day(37),
    ballots: [
      {
        ...row("us-core-cycle", "US Core", "FHIR-us-core", "us/core/"),
        dates: { signup: day(-32), cutoff: day(-1), opens: day(-1), ends: day(29) },
        exception: "Earlier voting window",
      },
      row("ipa-cycle", "International Patient Access", "FHIR-ipa", "uv/ipa/"),
      row("ips-cycle", "International Patient Summary", "FHIR-ips", "uv/ips/"),
      {
        ...row("smart-cycle", "SMART App Launch", "FHIR-smart-app-launch", "smart-app-launch/"),
        dates: { signup: day(-1), cutoff: day(10), opens: day(10), ends: day(40) },
        exception: "Later start",
      },
      {
        ...row("bulk-cycle", "Bulk Data Access", "FHIR-bulk-data", "uv/bulkdata/"),
        state: "postponed",
        exception: "Awaiting revised dates",
      },
    ],
  };
  const special: Cycle = {
    ...cycle,
    code: "demo-special",
    name: "Special review · Demo",
    outOfCycle: true,
    ballots: [row("special-cycle", "FHIR Extensions", "FHIR-extensions", "extensions/")],
  };
  return [cycle, special].flatMap((c) => [
    cycleResource(c, owner),
    ...c.ballots.map((b) => scheduledForm(c, b, owner)),
  ]);
}
