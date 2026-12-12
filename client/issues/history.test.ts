import { expect, test } from "bun:test";
import { EXT } from "../../src/model";
import type { QuestionnaireResponse } from "../../src/forms/model";
import { issueHistory } from "./history";

test("one bulk Task version holds multiple replay records, separate from a subsequent live action", () => {
  const target = "Task/jira-fhir-35153";
  function form(id:string, code:string, to:string, authored:string, note?:string): QuestionnaireResponse {
    return {
      resourceType:"QuestionnaireResponse", id, status:"completed", subject:{reference:target}, authored,
      extension:[{url: EXT.transitionRecord, extension:[{url:"code",valueCode:code},{url:"to",valueCode:to}]}],
      item:note ? [{linkId:"note",answer:[{valueString:note}]}] : [],
    };
  }
  const first = form("jr-a","create","submitted","2022-01-07T23:22:54Z");
  const next = form("jr-b","triage","triaged","2022-01-19T22:30:01Z");
  const live = form("local","reopen","triaged","2026-12-01T10:00:00Z");
  const changes = [first,next,live].map(r => ({
    target:[{reference:target+"/_history/"+(r === live ? "2" : "1")},{reference:"QuestionnaireResponse/"+r.id+"/_history/1"}],
  }));
  const records = issueHistory(target,changes,[first,next,live,{...next,id:"jr-other",subject:{reference:"Task/other"}}]);
  expect(records.imported.map(x=>x.code)).toEqual(["triage","create"]);
  expect(records.native.has("1")).toBeFalse();
  expect(records.native.get("2")?.form).toBe(live);
  const bridge = form("jr-bridge","apply","applied","2020-04-13T18:53:06.819Z","Bridging Jira's move Triaged -> Applied");
  expect(issueHistory(target,[],[bridge]).imported[0].inferred).toBeTrue();
});
