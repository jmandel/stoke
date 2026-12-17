import { CREDITED_AUTHOR } from "../model";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { profilePin } from "../community/profileNavigation";
import { sourcePin } from "../community/sourceRepair";
import { CommentCredits, authorCredits, packetCredits, sealCredits, decisionFile } from "./sourceCredits";
import { attributionResolver, reviewedJira } from "./reviewedPeople";
import { sourceKey, type Review } from "./reconciliation";
import { jiraEventActors } from "./jiraEventActors";
import { jiraAccountSystem, JiraCommentAccounts } from "./jiraAccounts";

const systems = [jiraAccountSystem, "confluence.hl7.org"];
const people = ["baseline", "other", "third"].map((id) => ({
  resourceType: "Practitioner",
  id,
  name: [{ text: "Same Name" }],
}));
const heads = people.map((p) => ({
  key: "Practitioner/" + p.id,
  body: JSON.stringify(p),
  version: 3,
  scope: "public",
}));
const reviews: Review[] = systems.map((system, i) => ({
  source: { key: sourceKey(system, "42"), names: ["Same Name"], handles: ["same"], contexts: [] },
  version: String(i).repeat(64),
  target: "baseline",
  status: "linked",
  candidates: [],
}));
const bindings = reviews.map(({ source: { key, names, handles } }) => ({
  key,
  names,
  handles,
  target: "baseline",
  targetName: "Same Name",
}));
function decision(i = 0, reverse = false) {
  return {
    pin: sourcePin(reviews[i].source.key),
    stamp: reviews[i].version,
    from: "baseline",
    to: people[i + 1].id,
    fromPin: profilePin(3, heads[0].body),
    toPin: profilePin(3, heads[i + 1].body),
    evidence: "Provenance/source-" + i + "/_history/1",
    reviewer: "Practitioner/officer",
    decision: reverse ? "reverse" : "apply",
    version: reverse ? 2 : 1,
    approvalCase: "Task/check-" + i + "/_history/2",
  };
}

test("independent keyed credits replay and reverse through unchanged account bindings", () => {
  const original = structuredClone(bindings);
  const user = { username: "same", name: "Same Name" };
  const accounts = new JiraCommentAccounts();
  const author = { name: "same", displayName: "Same Name", key: "42" };
  const note = { author: user, created_at: "today", body: "note" };
  const raw = {
    fields: { comment: { startAt: 0, total: 1, comments: [{ author, created: "today", body: "note", id: "1" }] } },
  };
  accounts.observe(raw);
  accounts.observeSelected({ comments: [note] }, raw);
  for (const [jira, wiki] of [
    [true, false],
    [true, true],
    [false, true],
    [false, false],
  ]) {
    const rows = [decision(0, !jira), decision(1, !wiki)];
    const resolve = attributionResolver(bindings, people, authorCredits(rows, reviews, bindings, heads).credits);
    const reader = reviewedJira(resolve, "unknown", accounts);
    const event: any = { id: "source", target: [{ reference: "Task/issue" }] };
    jiraEventActors(resolve, accounts, "strict").attribute("move", event, user);
    expect(event.agent[0].who.reference).toBe("Practitioner/" + (jira ? "other" : "baseline"));
    expect(reader.comment(user, accounts.commentKey(note))).toBe(jira ? "other" : "baseline");
    if (jira) expect(() => reader.comment(user)).toThrow("exact Jira");
    expect(resolve.author(systems[1], "42").id).toBe(wiki ? "third" : "baseline");
    expect(resolve(systems[1], "42").id).toBe("baseline");
    expect(reader.id(user)).toBe("baseline");
    expect(reader.handle("same")).toBe("baseline");
    expect(bindings).toEqual(original);
  }
  raw.fields.comment.comments[0].author.key = "different";
  accounts.observeSelected({ comments: [note] }, raw);
  expect(accounts.commentKey(note)).toBeUndefined();
});

test("reject drift in the original source, mapping, profiles or decision on apply and reversal", () => {
  for (const reverse of [false, true]) {
    const d = decision(0, reverse);
    for (const invalid of [
      { stamp: "f".repeat(64) },
      { pin: "f".repeat(64) },
      { from: "other" },
      { version: 0 },
      { extra: "credit" },
    ])
      expect(() => authorCredits([{ ...d, ...invalid }], reviews, bindings, heads)).toThrow();
    expect(() => authorCredits([d, d], reviews, bindings, heads)).toThrow();
    expect(() => authorCredits([d], reviews.slice(1), bindings, heads)).toThrow();
    expect(() => authorCredits([d], reviews, [{ ...bindings[0], handles: ["else"] }], heads)).toThrow();
    for (const i of [0, 1]) {
      for (const drift of [
        { scope: "private" },
        { version: 4 },
        { body: JSON.stringify({ ...people[i], active: true }) },
      ])
        expect(() =>
          authorCredits(
            [d],
            reviews,
            bindings,
            heads.map((h, j) => (i === j ? { ...h, ...drift } : h)),
          ),
        ).toThrow();
    }
  }
});

test("private manifest requires the exact authorship overlay, while legacy packets still load", () => {
  const root = mkdtempSync(join(tmpdir(), "credits-"));
  try {
    const packet = join(root, "review");
    mkdirSync(packet);
    const put = (file: string, value: any) => {
      const bytes = JSON.stringify(value, null, 2) + "\n";
      writeFileSync(file, bytes);
      return createHash("sha256").update(bytes).digest("hex");
    };
    const path = join(packet, "bindings.json");
    const hash = put(path, bindings);
    put(join(packet, "resolved.json"), reviews);
    expect(packetCredits(path, bindings)).toBeUndefined();
    const pin = put(join(root, decisionFile), [decision()]);
    const proof = sealCredits(packet, root, pin, heads);
    expect(() => packetCredits(path, bindings)).toThrow();
    const manifest = { sourceCredits: proof, inputs: { [decisionFile]: pin }, bindings: hash };
    put(join(root, "manifest.json"), manifest);
    expect(packetCredits(path, bindings)?.get(bindings[0].key)?.to).toBe("other");
    expect(() => packetCredits(path, bindings, { ...manifest, sourceCredits: undefined })).toThrow();
    for (const name of ["bindings.json", "resolved.json", decisionFile, "source-profiles.json"]) {
      const file = join(packet, name);
      const bytes = readFileSync(file);
      unlinkSync(file);
      expect(() => packetCredits(path, bindings)).toThrow();
      put(file, []);
      expect(() => packetCredits(path, bindings)).toThrow();
      writeFileSync(file, bytes);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("wiki and issue bylines preserve sender, quote data and all replay actors", () => {
  for (const [parent, id] of [
    ["Composition/cf-43", "cf-c-123"],
    ["Task/jira-fhir-1", "jira-c-abc"],
  ]) {
    const original = {
      resourceType: "Communication",
      id,
      sender: { reference: "Practitioner/original" },
      partOf: [{ reference: parent }],
      extension: [{ url: "urn:quote", valueString: "keep" }],
    };
    const proof = { resourceType: "Provenance", agent: [{ who: { reference: "Practitioner/original" } }] };
    const records: unknown[] = structuredClone([original, proof]);
    const bylines = new CommentCredits();
    bylines.record(id, "original", "original");
    bylines.apply(records);
    expect(records).toEqual([original, proof]);
    bylines.record(id, "original", "corrected");
    bylines.apply(records);
    expect(records).toEqual([
      {
        ...original,
        extension: [
          ...original.extension,
          { url: CREDITED_AUTHOR, valueReference: { reference: "Practitioner/corrected" } },
        ],
      },
      proof,
    ]);
    expect(() => bylines.apply(records)).toThrow();
    expect(() => bylines.apply([{ ...original, sender: { reference: "Practitioner/unrelated" } }])).toThrow();
    expect(() => bylines.apply([proof])).toThrow();
  }
});
