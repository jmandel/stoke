import { handoffAccess, handoffPrompt } from "./targets";
import { expect, test } from "bun:test";
import { communityTarget } from "./community";
import { llmsShort, llmsFull } from "./llms";

const origin = "https://workspace.invalid";
const ctx = {
  publicUrl: origin,
  read: async () => undefined,
  writable: [],
  githubEnabled: false,
  native: true,
  mixed: true,
  demo: true,
};

test("one guide and guidance-only prompts describe the same actions", async () => {
  const brief = await llmsShort(ctx);
  expect(brief).not.toContain("HAPI stores");
  for (const [section, phrase] of [
    ["administration", "Manage access"],
    ["membership", "Leadership"],
    ["ballots", "Select all open"],
  ] as const) {
    const target = communityTarget(section);
    expect(target.guidanceOnly).toBe(true);
    expect(target.scopes).toHaveLength(0);
    const link = origin + "/llms-full.txt?section=" + section;
    expect(brief).toContain(link);
    const full = await llmsFull(ctx, section);
    const prompt = target.prompt({ origin, token: "must-not-copy", ownerName: "user-private-name" });
    expect(prompt).toContain(link);
    expect(prompt).toContain(phrase);
    expect(full).toContain(phrase);
    expect(prompt).not.toMatch(/must-not-copy|user-private-name|X-Stoke-Acting-As/);
  }
});

test("capabilities and ballot deep links reflect the workspace and selected round", async () => {
  expect(await llmsFull(ctx, "administration")).toContain("public and restricted");
  expect(await llmsFull({ ...ctx, mixed: false }, "administration")).toContain("public space creation only");
  expect(await llmsFull({ ...ctx, native: false }, "administration")).toContain("requires the native engine");
  expect(await llmsFull({ ...ctx, demo: false }, "ballots")).toContain("Only imported feedback");
  expect(communityTarget("ballots", { cycle: "Jan & Feb", round: "abc" }).prompt({ origin })).toContain(
    origin + "/ballots?cycle=Jan+%26+Feb&round=abc"
  );
});

test("space guidance separates standalone creation from steward-only official homes", async () => {
  const prompt = communityTarget("administration").prompt({ origin });
  for (const guide of [prompt, await llmsFull(ctx, "administration")]) {
    expect(guide).toContain("standalone space");
    expect(guide).toContain("/fhir/metadata for Organization/$create-with-home");
    expect(guide).toContain("Agent tokens cannot perform it");
  }
});

test("membership guidance keeps dated representation separate from authority", async () => {
  const prompt = communityTarget("membership").prompt({ origin });
  for (const guide of [prompt, await llmsFull(ctx, "membership")]) {
    expect(guide).toContain("/fhir/metadata for OrganizationAffiliation/{id}/$representative");
    expect(guide).toContain("Agent tokens cannot perform it");
    expect(guide).toContain("PractitionerRole/{id}/_history/{version}");
    expect(guide).toContain("Idempotency-Key");
    expect(guide).toContain("grants no access or ballot rights");
  }
});

test("identity case guidance keeps source credit distinct from ownership and delegation", async () => {
  for (const guide of [communityTarget("membership").prompt({ origin }), await llmsFull(ctx, "membership")]) {
    expect(guide).toContain("$confirm-source-repair");
    expect(guide).toContain("A separate human steward");
    expect(guide).toContain("Agent tokens cannot inspect or confirm identity cases");
  }
});

test("a broad grant from a guidance screen preserves limits and defaults to no grant", () => {
  for (const topic of ["administration","membership","ballots"] as const) {
    const target = communityTarget(topic);
    expect(handoffAccess(target, true).scopes.map(x => x.value)).toEqual(["all-issues","account"]);
    expect(handoffPrompt(target, {origin, scopedWorkspace:true})).toBe(target.prompt({origin}));
    for (const scope of ["all-issues","account"]) {
      const prompt = handoffPrompt(target, {origin,scope,scopedWorkspace:true,token:"test-only"});
      expect(prompt).toContain("Authorization: Bearer test-only");
      expect(prompt).toContain("Leave administration, token management, voting, publishing and discarding to me.");
      expect(prompt).toContain("Guide me in Stoke.");
      expect(prompt).not.toContain("Leave account selection and all changes to me.");
    }
  }
});
