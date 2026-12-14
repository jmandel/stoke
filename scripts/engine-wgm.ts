// Seed the IDs, authority and search vocabulary expected by the unmodified WGM driver.
// All fixture resources live only in the rehearsal database.
import { strict as assert } from "node:assert";
import {
  basicToTracker,
  trackerToBasic,
  spaceToGroup,
  issueToTask,
  joinTracker,
} from "../src/model";
import { FHIR_FEEDBACK } from "../src/workflow/hl7";
import { pageComposition } from "../src/wiki/model";
import { rosterFor } from "../src/wiki/membership";

const spaces = [
  ["cf-fhiri", "WG1", "FHIR Infrastructure"],
  ["cf-fmg", "FMG", "FHIR Management Group"],
  ["cf-fhir", "FHIR", "FHIR"],
];
const subjects = [
  "Minutes",
  "Agenda",
  "Infrastructure",
  "FHIR",
  "Connectathon",
  "2026",
  "2025",
  "Workflow",
  "Meeting",
  "Guide",
  "Proposals",
  "Publication",
  "Ballot",
  "Data",
];
export function wgmSeed(seed: any[]) {
  const trackerIndex = seed.findIndex(
    (r) => r.resourceType === "Basic" && r.id === "tracker-fhir"
  );
  assert(trackerIndex >= 0);
  const config = { ...basicToTracker(seed[trackerIndex]), counter: 481 };
  const tracker = joinTracker(
    config,
    FHIR_FEEDBACK.workflow,
    FHIR_FEEDBACK.fieldSet
  );
  seed[trackerIndex] = trackerToBasic(config);
  const recorder = "u-you";
  const person = (id: string, text: string) => ({
    resourceType: "Practitioner",
    id,
    name: [{ text }],
  });
  seed.push(
    person(recorder, "Synthetic recorder"),
    rosterFor("cf-fhiri", [
      { person: recorder, role: "cochair", start: "2000-01-01" },
    ])
  );
  for (let n = 1; n <= 450; n++)
    seed.push(person("attendee-" + n, "LOAD ONLY attendee " + n));
  for (const [index, [id, key, name]] of spaces.entries()) {
    seed.push(
      spaceToGroup({
        id,
        key,
        name,
        members: [recorder],
        lead: recorder,
        trackers: [config.id],
        description: "",
        color: "#41588d",
      })
    );
    for (let i = 0; i < subjects.length * 2; i++) {
      const date = new Date(Date.UTC(2026, 9, i + 1)).toISOString();
      seed.push({
        ...pageComposition({
          space: id,
          id: "cf-" + (1000 + 100 * index + i),
          title:
            name +
            " " +
            subjects[i % subjects.length] +
            " " +
            date.slice(0, 10),
          author: "attendee-" + (1 + index + 3 * i),
          date,
          sections: [
            {
              markdown:
                "## Working group report\n\nReview agenda items and record follow-up decisions.",
            },
          ],
        }),
        meta: { lastUpdated: date },
      });
    }
  }
  // The driver chooses any of eight fifty-row result windows.
  for (let n = 2; n <= config.counter; n++) {
    const created = new Date(Date.UTC(2026, 9, 1, 0, n)).toISOString();
    seed.push(
      issueToTask(
        {
          id: "agenda-" + n,
          key: "FHIR-" + n,
          tracker: config.id,
          space: spaces[n % spaces.length][0],
          summary: subjects[n % subjects.length] + " feedback " + n,
          description: "Compare the example with its normative wording.",
          type: "change-request",
          status: "triaged",
          done: false,
          priority: "routine",
          labels: [],
          links: [],
          created,
          updated: created,
          reporter: "attendee-" + (1 + (n % 450)),
          fields: {
            workgroup: [spaces[n % spaces.length][2]],
            specification: ["FHIR-core"],
          },
        },
        tracker
      )
    );
  }
}

export async function runWgm(proxy: Bun.Subprocess, profile: string) {
  const driver = Bun.spawn(
    [process.execPath, "--no-env-file", "scripts/load-wgm.ts", profile],
    {
      stdout: "inherit",
      stderr: "inherit",
      env: {
        HOME: process.env.HOME,
        PATH: process.env.PATH,
        TMPDIR: process.env.TMPDIR,
        STOKE_WGM_REHEARSAL: String(proxy.pid),
        BUN_CONFIG_MAX_HTTP_REQUESTS: "640",
      },
    }
  );
  try {
    await Promise.race([
      proxy.exited.then(() => {
        throw Error("Rehearsal proxy stopped");
      }),
      driver.exited.then((code) => assert.equal(code, 0, "WGM driver")),
    ]);
  } finally {
    if (driver.exitCode === null) driver.kill();
    await driver.exited;
  }
}

// No probes, reads or writes until the child confirms both its bind and
// the unique ephemeral upstream it received from this test process.
export async function waitForRehearsalProxy(
  child: Bun.Subprocess,
  upstream: string
) {
  const stream = child.stdout;
  if (!stream || typeof stream === "number")
    throw Error("Missing child output");
  const ready = Promise.withResolvers<void>();
  const timer = setTimeout(
    () => ready.reject(Error("No rehearsal startup message")),
    15000
  );
  const output = async () => {
    let buffer = "";
    for await (const data of stream) {
      process.stdout.write(data);
      if (buffer.length < 65536) {
        buffer += new TextDecoder().decode(data);
        if (buffer.includes("Stoke on :18880 -> " + upstream + " "))
          ready.resolve();
      }
    }
    ready.reject(Error("Rehearsal proxy stopped before startup"));
  };
  void output().catch(ready.reject);
  try {
    await ready.promise;
  } finally {
    clearTimeout(timer);
  }
}
