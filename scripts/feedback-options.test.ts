import {expect,test} from "bun:test";
import {feedbackSets,loadFeedbackSets} from "./import-feedback-options";
import {feedbackPrefill,optionSystem} from "../src/workflow/feedback";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("only explicit report context can seed the form",()=>{
  const link=new URLSearchParams("specification=FHIR-core&raisedinversion=R5&relatedartifacts=A&relatedartifacts=B&relatedartifacts=A&resolution=accepted&status=resolved&relatedurl=javascript:alert(1)&issueType=bad");
  expect(feedbackPrefill(link)).toEqual({specification:["FHIR-core"],raisedinversion:["R5"],relatedartifacts:["A","B"]});
  expect(feedbackPrefill(new URLSearchParams())).toEqual({});
});

test("catalogue keeps Jira keys and inactive records across FHIR and CDA without assuming version membership",()=>{
  const spec={key:"FHIR-core",name:"Core",version:[{key:"R5",name:"R5"}],page:[{key:"FHIR-core-search",name:"Search"}],artifact:[{key:"FHIR-core-old",name:"Old",deprecated:true}]};
  const sets=feedbackSets([spec,{...spec,key:"CDA-ccda",name:"C-CDA"},{...spec,key:"V2-base",name:"V2"}],"2026-01-01T00:00:00Z");
  expect(sets.map(s=>s.id)).toEqual(["jira-FHIR-core","jira-FHIR","jira-CDA-ccda","jira-CDA"]);
  expect(sets[0].expansion.contains[2]).toEqual({system:optionSystem("relatedartifacts"),code:"FHIR-core-old",display:"Old",inactive:true});
  expect(sets[3].expansion.contains).toEqual([{system:optionSystem("specification"),code:"CDA-ccda",display:"C-CDA"}]);
  expect(()=>feedbackSets([spec,spec],"")).toThrow();
});

test("specifications are read from the local snapshot only", async () => {
  const dir = mkdtempSync(join(tmpdir(), "specifications-"));
  try {
    const file = join(dir, "SPECS.json");
    await expect(loadFeedbackSets(file)).rejects.toThrow("jira:specifications");
    writeFileSync(file, JSON.stringify([{key:"FHIR-core",name:"Core",version:[],page:[]}]));
    const sets = await loadFeedbackSets(file);
    expect(sets.map(s=>s.id)).toEqual(["jira-FHIR-core","jira-FHIR"]);
    expect(await loadFeedbackSets(file)).toEqual(sets);
  } finally {
    rmSync(dir, { recursive: true });
  }
});
