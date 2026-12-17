import { expect, test } from "bun:test";
import { load, people } from "./deck";

test("frozen persona decks balance jobs and keep scoring information out of retrieval", () => {
  const roles = new Set(people.map((p) => p.id));
  expect(roles.size).toBe(5);
  for (const split of ["development", "validation"] as const) {
    const { tasks, inputs } = load(split);
    const count = split === "development" ? 5 : 3;
    expect(tasks.length).toBe(count * roles.size);
    expect(inputs.length).toBe(tasks.length * 2);
    expect(new Set(inputs.map((i) => i.id)).size).toBe(inputs.length);
    for (const role of roles)
      expect(tasks.filter((t) => t.persona === role)).toHaveLength(count);
    for (const t of tasks) {
      expect(
        [t.family, t.situation, t.evidence, ...t.attempts].every((s) =>
          s?.trim()
        )
      ).toBe(true);
      expect(t.attempts[0]).not.toEqual(t.attempts[1]);
      expect(["queue", "compare", "diagnose", "navigate", "trace"]).toContain(
        t.intent
      );
      expect(["masthead", "workbench"]).toContain(t.surface);
      if (t.surface === "workbench") expect(t.group).toBe("issues");
      expect(inputs.filter((i) => i.id.startsWith(t.id))).toEqual(
        t.attempts.map((query, i) => ({
          id: t.id + (i ? "b" : "a"),
          query,
          surface: t.surface,
        }))
      );
    }
  }
});

test("hold out whole task families and their reformulations", () => {
  const dev = load("development"),
    validation = load("validation");
  const normalize = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "");
  const queries = new Set(dev.inputs.map((i) => normalize(i.query)));
  const families = new Set(dev.tasks.map((t) => t.family));
  expect(validation.tasks.some((t) => families.has(t.family))).toBe(false);
  expect(validation.inputs.some((i) => queries.has(normalize(i.query)))).toBe(
    false
  );
  // Identical input deliberately tests two different needs within development.
  expect(dev.tasks[15].attempts[1]).toBe(dev.tasks[16].attempts[0]);
  expect(dev.tasks[15].intent).not.toBe(dev.tasks[16].intent);
});
