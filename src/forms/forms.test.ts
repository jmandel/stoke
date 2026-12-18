// bun test src/forms
import { describe, expect, test } from "bun:test";
import { checkMapping, extractIssue, formIssueRoute, readMapping } from "./extract";
import { buildItems, prefillState, responseFrom, stateFromResponse, validateState, answersByLinkId, type FillState } from "./model";
import { feedbackSurvey, issueReport, testReport } from "./__fixtures__/samples";
import { columnsFor, histogram, rowsFor, summarize, toCsv } from "./summary";
import { checkForm, duplicateItem, moveItem, removeItem, renameLinkId } from "./tree";

import { compiledCacheSize, evaluate, ExprError, hasExpressions, MAX_COMPILED_EXPRESSIONS, SDC, toAnswerValues, varsFor } from "./sdc";

test("form issue extraction never infers a tracker from ordering or a scoped workspace", () => {
  const space = { id: "example", trackers: ["one"] };
  expect(formIssueRoute(false, [space])).toEqual({ spaceId: space.id, trackerId: "one" });
  expect(formIssueRoute(true, [space]).error).toMatch(/collect responses only/);
  expect(formIssueRoute(false, []).error).toMatch(/one matching space/);
  expect(formIssueRoute(false, [space, space]).error).toMatch(/one matching space/);
  expect(formIssueRoute(false, [{ ...space, trackers: [] }]).error).toMatch(/no tracker/);
  for (const trackers of [["one", "two"], ["two", "one"]]) {
    expect(formIssueRoute(false, [{ ...space, trackers }]).error).toMatch(/multiple trackers/);
  }
});

test("only SDC forms require the evaluator, including expressions in nested items", () => {
  const item = { linkId: "a", type: "string", enableWhen: [{ question: "b", operator: "exists", answerBoolean: true }] };
  expect(hasExpressions({item: [item], extension: [{url: "urn:custom"}]})).toBe(false);
  for (const url of Object.values(SDC)) {
    expect(hasExpressions({item: [item, {item: [{extension: [{url}]}]}]})).toBe(true);
  }
  expect(hasExpressions({extension: [{url: SDC.variable}]})).toBe(true);
});

describe("extract", () => {
  const q = issueReport();
  const qr = responseFrom(q, {
    summary: "Token request | rejected with invalid_scope",
    kind: "cannot-connect", area: ["auth", "dicomweb"], version: "2026-12-17",
    steps: "1. Launch the viewer\n2. Request a study", actual: "invalid_scope", blocking: true, deadline: "2027-01-05",
  });

  test("mapping round-trips and checks clean", () => {
    const m = readMapping(q)!;
    expect(m.space).toBe("SIA");
    expect(m.fields.map((f) => f.target)).toEqual(["summary", "description", "type", "priority", "labels"]);
    expect(checkMapping(q, m)).toEqual([]);
  });

  test("response -> issue fields", () => {
    const i = extractIssue(q, qr)!;
    expect(i.space).toBe("SIA");
    expect(i.summary).toBe("Token request | rejected with invalid_scope");
    expect(i.type).toBe("bug");
    expect(i.priority).toBe("asap");
    expect(i.labels).toEqual(["from-form", "authorization", "dicomweb-retrieval"]);
    expect(i.description).toStartWith("Found testing against guide version 2026-12-17.\n\n**Steps to reproduce**\n\n1. Launch the viewer\n2. Request a study");
    expect(i.description).toContain("| Question | Answer |");
    expect(i.description).toContain("| One-line summary | Token request \\| rejected with invalid_scope |");
    expect(i.description).toContain("| Steps to reproduce | 1. Launch the viewer<br>2. Request a study |");
    expect(i.description).toContain("| Area | Authorization, DICOMweb retrieval |");
  });

  test("unmapped answer falls back to default priority; no mapping -> undefined", () => {
    const i = extractIssue(q, responseFrom(q, { summary: "x", kind: "slow", version: "1", steps: "s" }))!;
    expect(i.priority).toBe("routine");
    expect(extractIssue(feedbackSurvey(), responseFrom(feedbackSurvey(), {}))).toBeUndefined();
  });

  test("checkMapping reports a missing question", () => {
    const m = readMapping(q)!;
    expect(checkMapping(q, { ...m, fields: [...m.fields, { target: "summary", linkId: "nope" }] })).toContain("Summary uses question “nope”, which is not in the form");
  });
});

describe("fill state", () => {
  const q = testReport();
  test("hidden answers are removed (enableWhen)", () => {
    const s = prefillState(q, { system: { "system-name": "viewer", role: "both" }, example: { "tried-example": true, "example-result": "no", "example-problem": "Bad kid" } });
    expect(answersByLinkId({ resourceType: "QuestionnaireResponse", status: "completed", item: buildItems(q, s) }).get("example-problem")).toEqual([{ valueString: "Bad kid" }]);
    // Turn the trigger off: the dependent answers disappear from the response.
    const off: FillState = { ...s, answers: { ...s.answers, "example#0/tried-example": [{ valueBoolean: false }] } };
    const m = answersByLinkId({ resourceType: "QuestionnaireResponse", status: "completed", item: buildItems(q, off) });
    expect(m.has("example-result")).toBe(false);
    expect(m.has("example-problem")).toBe(false);
  });

  test("enableBehavior any + required only when shown", () => {
    const base = { system: { "system-name": "x", role: "client" } };
    expect(validateState(q, prefillState(q, base)).map((e) => e.linkId)).toEqual([]);
    const errs = validateState(q, prefillState(q, { ...base, example: { "tried-example": true, "example-result": "unclear" } }));
    expect(errs.map((e) => e.linkId)).toEqual(["example-problem"]);
  });

  test("repeating groups prefill, build and read back", () => {
    const qr = responseFrom(q, { system: { "system-name": "x", role: "server" }, test: [{ "test-resource": "CT chest", "test-outcome": "pass" }, { "test-resource": "MR brain", "test-outcome": "Failed" }] });
    const tests = qr.item!.filter((i) => i.linkId === "test");
    expect(tests.length).toBe(2);
    expect(tests[1].item!.find((i) => i.linkId === "test-outcome")!.answer![0].valueCoding.code).toBe("fail"); // matched by label
    const back = stateFromResponse(q, qr);
    expect(back.groups["test"]).toBe(2);
    expect(back.answers["test#1/test-resource"]).toEqual([{ valueString: "MR brain" }]);
    expect(buildItems(q, back)).toEqual(qr.item!);
  });

  test("shared form saves allow incomplete answers but still validate entered values", () => {
    const form = { ...q, item: [
      { linkId: "name", type: "string", required: true },
      { linkId: "website", type: "url" },
      { linkId: "count", type: "integer" },
    ] } as typeof q;
    const input = prefillState(form, {});
    expect(validateState(form, input).map((e) => e.linkId)).toEqual(["name"]);
    expect(validateState(form, input, undefined, { partial: true })).toEqual([]);
    input.answers.website = [{ valueUri: "missing-scheme" }];
    input.answers.count = [{ valueInteger: 2.5 }];
    expect(validateState(form, input, undefined, { partial: true }).map((e) => e.linkId)).toEqual(["website", "count"]);
  });

  test("required + type errors", () => {
    const s = feedbackSurvey();
    const errs = validateState(s, prefillState(s, { "years-fhir": 2.5 as any }));
    expect(errs.map((e) => e.linkId).sort()).toEqual(["again", "attended", "useful"].sort());
  });
});

describe("tree edits", () => {
  const q = testReport();
  test("sample forms pass checkForm", () => {
    for (const f of [testReport(), issueReport(), feedbackSurvey()]) expect(checkForm(f)).toEqual([]);
  });
  test("delete drops dependent conditions", () => {
    const r = removeItem(q, "tried-example");
    expect(r.droppedConditions).toBe(1);
  });
  test("duplicate gives fresh ids and rewires internal conditions", () => {
    const { q: q2, newId } = duplicateItem(q, "example");
    expect(newId).toBe("example-copy");
    expect(checkForm(q2)).toEqual([]);
  });
  test("rename updates enableWhen", () => {
    const q2 = renameLinkId(q, "example-result", "result");
    expect(checkForm(q2)).toEqual([]);
  });
  test("move", () => {
    const q2 = moveItem(q, "example", -1);
    expect(q2.item!.map((i) => i.linkId).slice(0, 2)).toEqual(["example", "system"]);
  });
});

describe("summary", () => {
  const q = feedbackSurvey();
  const rows = rowsFor([
    responseFrom(q, { attended: "few", useful: 4, activities: ["testing", "breakouts"], again: true, platform: "Teams", change: "Error, \"quoted\"" }, { id: "a" }),
    responseFrom(q, { attended: "first", useful: 5, activities: ["testing"], again: true }, { id: "b" }),
    responseFrom(q, { attended: "few", useful: 2, again: false, "why-not": "Time zones" }, { id: "c" }),
  ]);
  test("choice counts include open answers", () => {
    const s = summarize(q.item!.find((i) => i.linkId === "platform")!, rows) as any;
    expect(s.bars.find((b: any) => b.label === "Teams")).toEqual({ label: "Teams", count: 1, other: true });
    const f = summarize(q.item!.find((i) => i.linkId === "attended")!, rows) as any;
    expect(f.bars.map((b: any) => b.count)).toEqual([1, 2, 0, 0]);
  });
  test("numbers", () => {
    const s = summarize(q.item!.find((i) => i.linkId === "useful")!, rows) as any;
    expect([s.min, s.max, s.median]).toEqual([2, 5, 4]);
    expect(s.bins.map((b: any) => b.count)).toEqual([1, 0, 1, 1]);
  });
  test("csv quotes and escapes", () => {
    const csv = toCsv(columnsFor([q]), rows);
    expect(csv.split("\r\n")[0]).toStartWith("Response,Status,Author,Authored,Form version,Years working with FHIR,");
    expect(csv).toContain('"Error, ""quoted"""');
    expect(csv).toContain("Testing; Breakouts");
  });
});

describe("histogram", () => {
  test("integers over a wide range get whole-number bins", () => {
    const bins = histogram([1, 4, 7, 10], true);
    expect(bins.map((b: any) => b.label)).toEqual(["1–4", "5–8", "9–10"]);
    expect(bins.map((b: any) => b.count)).toEqual([2, 1, 1]);
  });
});

describe("SDC correctness & bounded LRU", () => {
  test("boolean coercion handles True/yes/1/False/no/0 cleanly and skips invalid values", () => {
    expect(toAnswerValues("boolean", [true, "true", "True", "YES", "1", 1])).toEqual([
      { valueBoolean: true },
      { valueBoolean: true },
      { valueBoolean: true },
      { valueBoolean: true },
      { valueBoolean: true },
      { valueBoolean: true },
    ]);
    expect(toAnswerValues("boolean", [false, "false", "False", "no", "0", 0])).toEqual([
      { valueBoolean: false },
      { valueBoolean: false },
      { valueBoolean: false },
      { valueBoolean: false },
      { valueBoolean: false },
      { valueBoolean: false },
    ]);
    expect(toAnswerValues("boolean", ["maybe", 2])).toEqual([]);
  });

  test("varsFor propagates ExprError on broken variable expressions instead of silently swallowing", () => {
    const brokenQ = {
      extension: [{ url: SDC.variable, valueExpression: { name: "bad", language: "text/fhirpath", expression: "1 + * 2" } }],
    };
    expect(() => varsFor(brokenQ, {}, {})).toThrow(ExprError);
  });

  test("compiled expression cache is a bounded LRU (evicts 1 entry at capacity, never cliff-clears)", () => {
    for (let i = 0; i < MAX_COMPILED_EXPRESSIONS + 25; i++) {
      expect(evaluate(String(i), {}, {})).toEqual([i]);
    }
    expect(compiledCacheSize()).toBe(MAX_COMPILED_EXPRESSIONS);
  });

  test("slim browser FHIRPath build cuts chunk >55% while preserving SDC, on-demand UCUM & full R4", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { browserFhirpathPlugin } = await import("./browserFhirpathPlugin");

    const dir = mkdtempSync(join(tmpdir(), "stoke-fp-slim-"));
    try {
      const built = await Bun.build({
        metafile: true,
        entrypoints: [join(import.meta.dir, "compiler.browser.ts")],
        outdir: dir,
        minify: true,
        splitting: true,
        target: "browser",
        plugins: [browserFhirpathPlugin()],
      });
      expect(built.success).toBe(true);
      const runtimeEntry = Object.entries(built.metafile!.outputs).find(([, v]) =>
        v.entryPoint?.endsWith("compiler.runtime.ts"),
      );
      expect(runtimeEntry).toBeDefined();
      expect(runtimeEntry![1].bytes).toBeLessThan(520_000);

      const mod = await import(join(dir, "compiler.browser.js"));
      await mod.prepareCompiler();
      expect(
        mod.compileExpression("item.where(linkId='a').answer.valueString")({
          resourceType: "QuestionnaireResponse",
          item: [{ linkId: "a", answer: [{ valueString: "ok" }] }],
        }),
      ).toEqual(["ok"]);
      expect(mod.compileExpression("%issue.status")({}, { issue: { resourceType: "Task", status: "requested" } })).toEqual([
        "requested",
      ]);

      // On-demand UCUM & non-Stoke clinical R4 resource loading
      await mod.prepareCompiler({
        extension: [
          { url: SDC.variable, valueExpression: { name: "u", language: "text/fhirpath", expression: "1 'kg' = 1000 'g'" } },
          { url: SDC.variable, valueExpression: { name: "m", language: "text/fhirpath", expression: "MedicationRequest.status" } },
        ],
      });
      expect(mod.compileExpression("1 'kg' = 1000 'g'")({})).toEqual([true]);
      expect(
        mod.compileExpression("MedicationRequest.status")({ resourceType: "MedicationRequest", status: "active" }),
      ).toEqual(["active"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);
});
