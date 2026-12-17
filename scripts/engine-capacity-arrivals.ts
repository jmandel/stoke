import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { involvedOf } from "../src/model";

// The same ordinal can select different issues in two copies of the corpus.
// Only the public import's numeric keys are eligible for opt-in diagnostics.
export function commentTarget(tasks: readonly string[], i: number) {
  const index = i % 3 === 0 ? 0 : i % tasks.length;
  const ref = tasks[index];
  assert(ref, "Missing sampled comment target");
  return { index, ref };
}

export function commentTrace(tasks: readonly string[], i: number) {
  const { index, ref } = commentTarget(tasks, i);
  const match = /^Task\/jira-fhir-([0-9]+)$/.exec(ref);
  return { index, sampleSize: tasks.length, ...(match ? { issue: "FHIR-" + match[1] } : {}) };
}

// A repeat comment from a participant may skip the parent Task write.
// Capture the original state once, outside all timed windows. Never log a
// participant list or use it to choose another target.
export function commentBaseline(tasks: readonly string[], rows: { key: string; version: number; body: string }[]) {
  const initial = new Map(rows.map(({ key, version, body }) => {
    const readers = involvedOf(JSON.parse(body)).filter(id => /^load-reader-\d+$/.test(id));
    return [key, { version, involved: new Set(readers) }] as const;
  }));
  assert(tasks.every(key => initial.has(key)), "Missing sampled Task at comment preflight");
  return {
    sampleHash: createHash("sha256").update(JSON.stringify(tasks)).digest("hex"),
    trace(i: number, actor: string) {
      const { ref } = commentTarget(tasks, i);
      const first = initial.get(ref)!;
      return { ...commentTrace(tasks, i), preflightVersion: first.version, involvedAtPreflight: first.involved.has(actor) };
    },
  };
}

// Validate before creating fixtures or starting workers. Diagnostic modes
// such as --preview-check can run without any numeric arguments.
export function arrivalPlan(args: string[]) {
  const [rawRate, rawSeconds] = args.filter(arg => !arg.startsWith("--"));
  const rate = Number(rawRate ?? 5);
  const seconds = Number(rawSeconds ?? 4);
  const wave = args.includes("--wave");
  assert(rate > 0 && seconds > 0 && Number.isSafeInteger(rate * seconds) &&
    ((rate <= 100 && seconds <= 300) || (rate <= 160 && seconds <= 30)),
    "Use a whole number of actions, up to 100/s for 300 s or 160/s for 30 s");
  if (wave) assert(rate * seconds % 400 === 0, "Use whole cycles of 400 readers for waves");
  return { rate, seconds, wave };
}

// One synthetic action per reader per wave. Hold request mix and mean rate
// constant, varying only the scheduled arrival times within a 400-reader cycle.
export function arrivalMs(j: number, jitter: number, rate: number, wave: boolean) {
  if (!wave) return ((j + jitter) * 1000) / rate;
  const cycle = 400000 / rate;
  const offset = j % 400 + jitter;
  return Math.floor(j / 400) * cycle + (offset < 200
    ? offset * 500 / 200
    : 500 + (offset - 200) * (cycle - 500) / 200);
}

// The full driver and the imported comment replay consume exactly the same
// random draws. A replay filters actions only after assigning ordinals.
export function arrivalSchedule(firstSeed: number, options: {
  rate: number; seconds: number; wave: boolean; contributions: boolean; threads: boolean; workspace: boolean;
}) {
  assert(Number.isSafeInteger(firstSeed));
  let seedValue = firstSeed;
  const rand = () => (seedValue = (Math.imul(seedValue, 1664525) + 1013904223) >>> 0) / 4294967296;
  const { rate, seconds, wave, contributions } = options;
  const kinds = [
    "filter",
    "task",
    "page",
    "tracker",
    "calendar",
    "filter",
    "home",
    "outline",
    "discovery",
    "task",
    "filter",
    "history",
    "page",
    "facets",
    "access",
    "filter",
    "task",
    "tracker",
    "discovery",
    "write",
  ];
  if (options.threads) kinds[kinds.indexOf("filter")] = "thread";
  if (options.workspace) kinds[kinds.lastIndexOf("filter")] = "workspace";
  return function* window(repeat = false) {
    if (repeat) seedValue = firstSeed;
    let deck: string[] = [];
    for (let j = 0; j < seconds * rate; j++) {
      if (!deck.length) {
        deck = kinds.slice();
        // Preserve the 5% write share and the same arrival and query streams.
        if (contributions) deck[deck.indexOf("write")] =
          ["create", "comment", "write", "comment"][(j / deck.length) % 4];
        for (let k = deck.length - 1; k > 0; k--) {
          const n = Math.floor(rand() * (k + 1));
          [deck[k], deck[n]] = [deck[n], deck[k]];
        }
      }
      const kind = deck.pop()!,
        user = (j * 173) % 400,
        i = Math.floor(rand() * 100000000);
      const scheduled = arrivalMs(j, rand(), rate, wave);
      yield { kind, i, user, scheduled, j };
    }
  };
}
