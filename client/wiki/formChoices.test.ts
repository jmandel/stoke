import { expect, test } from "bun:test";
import { CAT_EXT } from "../../src/connectathon/questionnaires";
import { canonicalOf, EXT_FORM, withSpace, type QuestionnaireResponse } from "../../src/forms/model";
import { isPageQuestionnaire } from "../../src/forms/pageEligibility";
import { NS } from "../../src/model";
import { restrictedResult } from "../../src/spaceAdmin";
import { submitResponse } from "../forms/submission";
import { savedPlacement,canPlaceCollection, formPopularity, loadPageForms, rankForms, type PageFormChoice } from "./formChoices";

const owner = { url: EXT_FORM.owner, valueReference: { reference: "Practitioner/editor" } };
const form: PageFormChoice = {
  resourceType: "Questionnaire", id: "sprint", title: "Sprint", status: "active",
  url: "https://example.org/sprint", version: "1", extension: [owner],
};
const canonical = canonicalOf(form);
const body: QuestionnaireResponse = {
  resourceType: "QuestionnaireResponse", questionnaire: canonical, status: "completed",
  item: [{ linkId: "q", answer: [{ valueString: "Answer" }] }],
};

test("page forms require an ordinary, owned and active version", () => {
  expect(isPageQuestionnaire(form)).toBe(true);
  for (const patch of [
    { status: "draft" as const }, { status: "retired" as const }, { version: undefined }, { url: undefined },
    { url: "urn:foo|1" }, { extension: [] }, { id: "cfm-123" }, { id: "stoke-attendance-v1" },
    { id: "wgm-abc" }, { url: NS + "/Questionnaire/ballot-round" },
    { identifier: [{ system: NS + "/identifier/cf-form-item" }] },
    ...[EXT_FORM.workflow, EXT_FORM.createsIssue, CAT_EXT.formRole].map(url => ({
      extension: [owner, { url, valueCode: "participation" }],
    })),
  ]) expect(isPageQuestionnaire({ ...form, ...patch })).toBe(false);
});

async function withFetch(send: (url: URL, options: RequestInit) => Response, run: () => Promise<void>) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "location");
  const original = globalThis.fetch;
  try {
    Object.defineProperty(globalThis, "location", { configurable: true, value: new URL("https://example.org") });
    globalThis.fetch = (async (url: URL, options: RequestInit) => send(url, options)) as typeof fetch;
    await run();
  } finally {
    globalThis.fetch = original;
    if (previous) Object.defineProperty(globalThis, "location", previous);
    else Reflect.deleteProperty(globalThis, "location");
  }
}

test("picker excludes private and unknown spaces, counts each version across pages without loading answers", async () => {
  const second = { ...form, id: "sprint2", version: "2" };
  const third = { ...form, id: "third", title: "Aardvark", url: "urn:third" };
  const rows = [form, second, withSpace(third, "visible"), withSpace(form, "private"), withSpace(form, "unknown")];
  let calls = 0;
  await withFetch(url => {
    calls++;
    const params = url.searchParams;
    if (url.pathname === "/fhir/Questionnaire") {
      expect(params.get("_elements")?.split(",")).toContain("description");
      return Response.json({ entry: [
        ...rows.map(resource => ({ resource })),
        { resource: { ...form, id: "panel" }, search: { extension: [{ url: restrictedResult, valueBoolean: true }] } },
      ] });
    }
    expect(url.pathname).toBe("/fhir/QuestionnaireResponse");
    if (params.has("_cursor"))
      return Response.json({ entry: [{ resource: { ...body, status: "amended" } }] });
    expect(params.get("_elements")).toBe("questionnaire,status");
    expect(params.get("questionnaire")?.split(",")).toEqual([canonical, canonicalOf(second), canonicalOf(third)]);
    return Response.json({
      entry: [body, { ...body, status: "in-progress" }, { ...body, questionnaire: canonicalOf(second) },
        { ...body, questionnaire: form.url + "|9" }].map(resource => ({ resource })),
      link: [{ relation: "next", url: "/fhir/QuestionnaireResponse?_cursor=2" }],
    });
  }, async () => {
    const signal = new AbortController().signal;
    const forms = await loadPageForms(signal, [{ id: "visible" }, { id: "private", restricted: true }]);
    expect(forms.map(q => q.id)).toEqual(["sprint", "sprint2", "third"]);
    const counts = await formPopularity(forms, signal);
    expect(rankForms(forms, counts).map(r => [r.q.id, r.count])).toEqual([["sprint", 2], ["sprint2", 1], ["third", 0]]);
    expect(calls).toBe(3);
  });
});

test("ambiguous submission retries reuse the identifier and preserve changed answers for amendment", async () => {
  const nonce = "editor-attempt";
  let saved: QuestionnaireResponse | undefined;
  let earlier: QuestionnaireResponse | undefined;
  const recover = (qr: QuestionnaireResponse) => { earlier = qr; };
  await withFetch((url, options) => {
    const token = NS + "/identifier/form-submission|" + nonce;
    if (options.method === "POST") {
      expect(new URLSearchParams(new Headers(options.headers).get("If-None-Exist")!).get("identifier")).toBe(token);
      if (saved) return Response.json({}, { status: 409 });
      saved = { ...JSON.parse(options.body as string), id: "qr1", author: { reference: "Practitioner/editor" } };
      throw Error("Lost response");
    }
    expect(url.searchParams.get("identifier")).toBe(token);
    return Response.json({ entry: [{ resource: saved }] });
  }, async () => {
    await expect(submitResponse(body, "editor", nonce, recover)).rejects.toThrow("Lost response");
    expect((await submitResponse(body, "editor", nonce, recover)).id).toBe("qr1");
    expect(earlier).toBeUndefined();
    await expect(submitResponse({ ...body, item: undefined }, "editor", nonce, recover)).rejects.toThrow("earlier version");
    expect(earlier).toEqual(saved);
    await expect(submitResponse(body, "other", nonce, recover)).rejects.toThrow("confirm");
  });
});

test("picker prevents restricted references from escaping a space and keeps private submissions out",()=>{
  const spaces=[{id:"a",restricted:true},{id:"b"},{id:"c",restricted:true}];
  const current={status:"open",space:"a",count:1,visibility:"readers"};
  expect(canPlaceCollection(current,"a",spaces)).toBeTrue();
  expect(canPlaceCollection(current,"b",spaces)).toBeFalse();
  expect(canPlaceCollection(current,"c",spaces)).toBeFalse();
  expect(canPlaceCollection({...current,space:"b"},"a",spaces)).toBeTrue();
  expect(canPlaceCollection({...current,space:"missing"},"a",spaces)).toBeFalse();
  expect(canPlaceCollection({...current,status:"archived"},"a",spaces)).toBeFalse();
  expect(canPlaceCollection({...current,status:"closed"},"a",spaces,true)).toBeTrue();
  expect(canPlaceCollection({...current,visibility:"private"},"a",spaces,true)).toBeFalse();
  expect(canPlaceCollection({...current,count:0},"a",spaces,true)).toBeFalse();
});

test("saving into an existing private collection embeds no response ID",()=>{
  const c={id:"january",visibility:"private" as const};
  expect(savedPlacement("my-answer",c)).toBe("[Open form collection](/forms/collections/january)");
  expect(savedPlacement("my-answer",{...c,visibility:"readers"})).toContain("QuestionnaireResponse/my-answer");
  expect(savedPlacement("my-answer")).toEqual(savedPlacement("my-answer",{...c,visibility:"readers"}));
});

test("submission from a wiki draft pins the existing collection and its opening version", async () => {
  const target = {id:"may", versionId:"7", amend:"author" as const};
  let posts = 0;
  await withFetch((_url,options)=>{
    posts++;
    expect(new Headers(options.headers).get("X-Stoke-Collection-Version")).toBe("7");
    const sent = JSON.parse(options.body as string);
    expect(sent.extension[0].valueReference.reference).toBe("Basic/may");
    expect(sent.subject).toBeUndefined();
    return Response.json({...sent, id:"r1",author:{reference:"Practitioner/editor"}});
  },async()=>{
    const recover=()=>{ throw Error("Unexpected conflict") };
    await expect(submitResponse(body, "editor","nonce",recover,undefined,{id:"may", amend:"author"})).rejects.toThrow("Refresh");
    expect((await submitResponse(body, "editor","nonce",recover,undefined,target)).id).toBe("r1");
    expect(posts).toBe(1);
  });
});
